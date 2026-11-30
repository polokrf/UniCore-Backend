import { AIMessage, HumanMessage } from "@langchain/core/messages";
import redisClient from "../../lib/redis";

import {ChatPromptTemplate, MessagesPlaceholder} from "@langchain/core/prompts"
import { CHAT_CONDENSE_PROMPT, CHAT_SYSTEM_PROMPT } from "./chat.promt";
import { chatModal } from "../../lib/llm";
import { StringOutputParser } from "@langchain/core/output_parsers";
import { vectorStore } from "../../lib/vectoreStore";
import { prisma } from "../../lib/prisma";

import { IChatResponse, ISendChatMessagePayload } from "./chat.interface";
import crypto from 'crypto'
import { AppError } from "../../utils/AppError";

const TOP_K_COURSES=4;
const MAX_HISTORY_MESSAGE =10;
const  HISTORY_TTL_SECONDS =60*60;

// The store is configured with cosine distance (lower is better). Keep a
// generous ceiling so clearly unrelated documents are filtered out without
// discarding reasonable matches.
const MAX_COSINE_DISTANCE = 0.75;
// If the store is switched to normalized similarity scores, higher is better.
const MIN_SIMILARITY_SCORE = 0.25;

type TStoreMessage =  { role: 'human' | 'ai', content:string }

// Session history is scoped to the authenticated user so a leaked or guessed
// session id can never read or append to another user's conversation.
const historyKey = (userId: string, sessionId: string) =>
  `chat:session:${userId}:${sessionId}`

const isStoreMessage = (value: unknown): value is TStoreMessage => {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  return (
    (message.role === 'human' || message.role === 'ai') &&
    typeof message.content === 'string'
  );
}

const getHistory = async(userId:string, sessionId:string):Promise<TStoreMessage[]> =>{
  const raw = await redisClient.get(historyKey(userId, sessionId))
  if (!raw) return []

  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isStoreMessage)
  } catch {
    return []
  }
}


const saveHistory = async(userId: string, sessionId: string,history:TStoreMessage[])=>{
  await redisClient.set(historyKey(userId, sessionId),JSON.stringify(history.slice(-MAX_HISTORY_MESSAGE)), {
    expiration:{type:"EX",value:HISTORY_TTL_SECONDS}
  })
  
}

const toLangChainMessages = (history: TStoreMessage[]) => {
 return  history.map(message =>
    message.role === 'human'
      ? new HumanMessage(message.content)
      : new AIMessage(message.content),
  );
};
const formatHistoryForCondense = (history: TStoreMessage[]): string =>
  history
    .map(message => `${message.role === 'human' ? 'User' : 'Assistant'}: ${message.content}`)
    .join('\n');

const condenseQuestionChain = ChatPromptTemplate.fromMessages([
  ['system', CHAT_CONDENSE_PROMPT],
  ['human', '{question}'],
])
  .pipe(chatModal)
  .pipe(new StringOutputParser());

const answerChain = ChatPromptTemplate.fromMessages([
  ['system', CHAT_SYSTEM_PROMPT],
  new MessagesPlaceholder('history'),
  [
    'human',
    `
    ## Retrieved Course Context

    {context}

    ## Current User Question

    {question}
  `,
  ],
])
  .pipe(chatModal)
  .pipe(new StringOutputParser());


  const retrieveCourseIds = async (searchQuery: string) => {
    const results = await vectorStore.similaritySearchWithScore(
      searchQuery,
      TOP_K_COURSES,
    );

    const usesSimilarityScore = vectorStore.scoreNormalization === 'similarity';

    return results
      .filter(([, score]) => {
        if (typeof score !== 'number' || !Number.isFinite(score)) {
          // Store did not expose a usable score; keep the document.
          return true;
        }
        return usesSimilarityScore
          ? score >= MIN_SIMILARITY_SCORE
          : score <= MAX_COSINE_DISTANCE;
      })
      .map(([document]) => document.metadata?.courseOfferingId)
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map(id => id.trim());
  };


const getCourseOfferingWithTeacherAndCourse = async (courseIds: string[]) => {
  if (!courseIds.length) {
    return [];
  }

  // const now = new Date();
  // const startOfToday = startOfDay(now);
  // const startOfTomorrow = addDays(startOfToday, 1);

  const courses = await prisma.courseOffering.findMany({
    where: {
      id: {
        in: courseIds,
      },
      isActive: true,
    },
    select: {
      id: true,
      fee: true,
      section: true,
      semester: {
        select:{
          term:true,
          startDate:true,
          endDate:true,
          year:true
        }
      },
      teacher: {
        select:{
          specialization:true,
          qualification:true,
          bio:true,

          user:{
            select:{
              name:true
            }
          }
        }
      },
      course: {
        select:{
          code:true,
          title:true,
          description:true,
          
          department:{
            select:{
              id:true,
              name:true,
              description:true
            }
          }
        }
      },
      capacity: true,
    },
  });

  return courses
};

type TChatCourse = Awaited<
  ReturnType<typeof getCourseOfferingWithTeacherAndCourse>
>[number];

const buildContext = (courses: TChatCourse[]) => {
  if (!courses.length) {
    return 'No matching course information was found.';
  }

  return courses
    .map(
      (course, index) => `
    Course ${index + 1}:

    Course Code: ${course.course.code},

    Course Title: ${course.course.title}
    Department: ${course.course.department.name}
    DepartmentId: ${course.course.department.id}
    Department Description: ${course.course.department.description ?? 'N/A'}

    Course Description: ${course.course.description ?? 'N/A'}

    Course Fee: ${course.fee ?? 'N/A'}
    Section: ${course.section}
    Capacity: ${course.capacity}

    Semester: ${course.semester.term}
    Semester Year: ${course.semester.year}

    Teacher Name: ${course.teacher?.user.name ?? 'Not Assigned'}
    Teacher Qualification: ${course.teacher?.qualification ?? 'N/A'}
    Teacher Specialization: ${course.teacher?.specialization ?? 'N/A'}
    Teacher Bio: ${course.teacher?.bio ?? 'N/A'}

  `,
    )
    .join('\n\n');
};

const sendMessage = async(payload:ISendChatMessagePayload, userId: string):Promise<IChatResponse> =>{
 const sessionId = payload.sessionId ?? crypto.randomUUID();
 const history = await getHistory(userId, sessionId)
 const historyMessages = toLangChainMessages(history)

 try {
  const searchQuery = history.length ? await condenseQuestionChain.invoke({
    history: formatHistoryForCondense(history),
    question : payload.message
  }): payload.message;


  const coursesId = await retrieveCourseIds(searchQuery)
  const courses = await getCourseOfferingWithTeacherAndCourse(coursesId)
   
  const answer = await answerChain.invoke({
    context: buildContext(courses),
    history:historyMessages,
    question: payload.message
  })

  await saveHistory(userId, sessionId, [
    ...history,
    { role : 'human', content: payload.message},
    {role: 'ai', content: answer},
  ]);

  

  return {
    sessionId,
    answer,
    courses: courses
  }

 } catch (error:any) {
  console.log('chat : fail generate ans',error.message)
  throw new AppError(500, 'something was worn plz try later')
 }
}


export const chatService = {
  sendMessage
}


