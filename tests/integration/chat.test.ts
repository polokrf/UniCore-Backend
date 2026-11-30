import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '../../generated/prisma/enums';
import { api } from '../helpers/api';
import { bearer, makeAccessToken } from '../helpers/auth';
import { prisma, resetDatabase } from '../helpers/db';
import {
  createCourse,
  createDepartment,
  createOffering,
  createSemester,
  createTeacher,
  createUser,
} from '../helpers/factories';
import redisClient from '../../src/lib/redis';

const chatMocks = vi.hoisted(() => ({
  answer: 'The course is Introduction to Testing.',
  fail: false,
  calls: [] as unknown[],
}));

const vectorMocks = vi.hoisted(() => ({
  results: [] as Array<[Record<string, unknown>, number]>,
  scoreNormalization: 'distance',
  fail: false,
}));

vi.mock('../../src/lib/llm', async () => {
  const { RunnableLambda } = await import('@langchain/core/runnables');
  const { AIMessage } = await import('@langchain/core/messages');

  return {
    chatModal: RunnableLambda.from(async (input: unknown) => {
      chatMocks.calls.push(input);
      if (chatMocks.fail) throw new Error('model unavailable');
      return new AIMessage(chatMocks.answer);
    }),
    embeddings: {},
  };
});

vi.mock('../../src/lib/vectoreStore', () => ({
  vectorStore: {
    get scoreNormalization() {
      return vectorMocks.scoreNormalization;
    },
    similaritySearchWithScore: vi.fn(async () => {
      if (vectorMocks.fail) throw new Error('vector unavailable');
      return vectorMocks.results;
    }),
  },
  closeVectorStore: vi.fn().mockResolvedValue(undefined),
}));

const historyKey = (userId: string, sessionId: string) =>
  `chat:session:${userId}:${sessionId}`;

const send = (token: string, payload: Record<string, unknown>) =>
  api()
    .post('/api/chat')
    .set(bearer(token))
    .send(payload);

const setup = async () => {
  const department = await createDepartment();
  const user = await createUser({ role: Role.STUDENT });
  const course = await createCourse({ department });
  const semester = await createSemester();
  const teacher = await createTeacher({ department });
  const offering = await createOffering({
    course,
    semester,
    teacher,
    fee: 1200,
  });
  vectorMocks.results = [
    [
      {
        pageContent: 'Course context',
        metadata: { courseOfferingId: offering.id },
      },
      0.1,
    ],
  ];
  return { user, offering, department, course, semester, teacher };
};

describe('AI chat', () => {
  beforeEach(async () => {
    await resetDatabase();
    await redisClient.flushDb();
    chatMocks.answer = 'The course is Introduction to Testing.';
    chatMocks.fail = false;
    chatMocks.calls = [];
    vectorMocks.results = [];
    vectorMocks.scoreNormalization = 'distance';
    vectorMocks.fail = false;
  });

  it('requires authentication and validates the message payload', async () => {
    const { user } = await setup();
    const token = makeAccessToken(user);

    expect((await api().post('/api/chat').send({ message: 'hello' })).status).toBe(
      401,
    );
    expect((await send(token, { message: '' })).status).toBe(400);
    expect((await send(token, { message: '   ' })).status).toBe(400);
    expect(
      (await send(token, { message: 'x'.repeat(1001) })).status,
    ).toBe(400);
    expect(
      (await send(token, { message: 'hello', sessionId: 'not-a-uuid' })).status,
    ).toBe(400);
  });

  it('answers with retrieved courses and persists bounded session history', async () => {
    const { user, offering } = await setup();
    const token = makeAccessToken(user);

    const response = await send(token, { message: 'Tell me about the course' });
    expect(response.status).toBe(200);
    expect(response.body.data.answer).toBe(chatMocks.answer);
    expect(response.body.data.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(response.body.data.courses).toHaveLength(1);
    expect(response.body.data.courses[0].id).toBe(offering.id);
    expect(response.body.data.courses[0].course.code).toBeDefined();
    expect(chatMocks.calls).toHaveLength(1);

    const history = JSON.parse(
      (await redisClient.get(
        historyKey(user.id, response.body.data.sessionId as string),
      )) as string,
    );
    expect(history).toEqual([
      { role: 'human', content: 'Tell me about the course' },
      { role: 'ai', content: chatMocks.answer },
    ]);

    const second = await send(token, {
      message: 'What is the fee?',
      sessionId: response.body.data.sessionId,
    });
    expect(second.status).toBe(200);
    expect(chatMocks.calls).toHaveLength(3);
    const secondHistory = JSON.parse(
      (await redisClient.get(
        historyKey(user.id, response.body.data.sessionId as string),
      )) as string,
    );
    expect(secondHistory).toHaveLength(4);
  });

  it('caps history at ten messages', async () => {
    const { user } = await setup();
    const token = makeAccessToken(user);
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const seeded = Array.from({ length: 10 }, (_, index) => ({
      role: index % 2 === 0 ? 'human' : 'ai',
      content: `message-${index}`,
    }));
    await redisClient.set(historyKey(user.id, sessionId), JSON.stringify(seeded), {
      expiration: { type: 'EX', value: 60 },
    });

    const response = await send(token, {
      message: 'new question',
      sessionId,
    });
    expect(response.status).toBe(200);

    const history = JSON.parse(
      (await redisClient.get(historyKey(user.id, sessionId))) as string,
    );
    expect(history).toHaveLength(10);
    expect(history.at(-1)).toEqual({
      role: 'ai',
      content: chatMocks.answer,
    });
  });

  it('scopes a session to the user who started it', async () => {
    const { user } = await setup();
    const other = await createUser({ role: Role.STUDENT });
    const ownerToken = makeAccessToken(user);
    const otherToken = makeAccessToken(other);

    const first = await send(ownerToken, { message: 'my private question' });
    expect(first.status).toBe(200);
    const sessionId = first.body.data.sessionId as string;
    expect(chatMocks.calls).toHaveLength(1);

    chatMocks.calls = [];
    const hijack = await send(otherToken, {
      message: 'what did I ask?',
      sessionId,
    });
    expect(hijack.status).toBe(200);
    // The second user has no history under this session id, so the condense
    // step is skipped and only the answer chain runs.
    expect(chatMocks.calls).toHaveLength(1);

    const ownerHistory = JSON.parse(
      (await redisClient.get(historyKey(user.id, sessionId))) as string,
    );
    const otherHistory = JSON.parse(
      (await redisClient.get(historyKey(other.id, sessionId))) as string,
    );
    expect(ownerHistory).toHaveLength(2);
    expect(ownerHistory[0].content).toBe('my private question');
    expect(otherHistory).toHaveLength(2);
    expect(otherHistory[0].content).toBe('what did I ask?');
  });

  it('filters distant vector matches and inactive offerings', async () => {
    const { user, offering } = await setup();
    const token = makeAccessToken(user);

    vectorMocks.results = [
      [
        {
          pageContent: 'Far away',
          metadata: { courseOfferingId: offering.id },
        },
        0.9,
      ],
    ];
    const filtered = await send(token, { message: 'course?' });
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.courses).toHaveLength(0);

    vectorMocks.scoreNormalization = 'similarity';
    vectorMocks.results = [
      [
        {
          pageContent: 'Too weak',
          metadata: { courseOfferingId: offering.id },
        },
        0.1,
      ],
    ];
    const lowSimilarity = await send(token, { message: 'course?' });
    expect(lowSimilarity.status).toBe(200);
    expect(lowSimilarity.body.data.courses).toHaveLength(0);

    vectorMocks.scoreNormalization = 'distance';
    vectorMocks.results = [
      [
        {
          pageContent: 'Inactive',
          metadata: { courseOfferingId: offering.id },
        },
        0.1,
      ],
    ];
    await prisma.courseOffering.update({
      where: { id: offering.id },
      data: { isActive: false },
    });
    const inactive = await send(token, { message: 'course?' });
    expect(inactive.status).toBe(200);
    expect(inactive.body.data.courses).toHaveLength(0);
  });

  it('returns a safe error when the vector store or model fails', async () => {
    const { user } = await setup();
    const token = makeAccessToken(user);

    vectorMocks.fail = true;
    const vectorFailure = await send(token, { message: 'course?' });
    expect(vectorFailure.status).toBe(500);
    expect(vectorFailure.body.message).toBe('something was worn plz try later');

    vectorMocks.fail = false;
    chatMocks.fail = true;
    const modelFailure = await send(token, { message: 'course?' });
    expect(modelFailure.status).toBe(500);
    expect(modelFailure.body.message).toBe('something was worn plz try later');
  });

  it('rate-limits public chat requests', async () => {
    const { user } = await setup();
    const token = makeAccessToken(user);

    for (let attempt = 0; attempt < 60; attempt += 1) {
      const response = await send(token, { message: 'hello' });
      expect(response.status).toBe(200);
    }

    const limited = await send(token, { message: 'hello' });
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
  });
});
