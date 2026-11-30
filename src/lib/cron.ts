import cron, { type ScheduledTask } from 'node-cron'
import { Prisma } from '../../generated/prisma/client'
import { Role } from '../../generated/prisma/enums'
import { reindexAllCourseOffering } from '../modules/chat/chat.indexing'
import { prisma } from './prisma'

const CLEAN_UP_INACTIVE_PATTERN = '*/10 * * * *'
const REINDEX_PATTERN = '0 3 * * *'

const MIN_INACTIVE_AGE_MS = 60 * 60 * 1000
const MAX_INACTIVE_AGE_MS = 7 * 24 * 60 * 60 * 1000

const scheduledTasks: ScheduledTask[] = []

const readErrorCode = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

const isForeignKeyError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  (error.code === 'P2003' || error.code === 'P2014')

const logCronError = (task: string, error: unknown): void => {
  console.error('[cron] task error', {
    task,
    kind: isForeignKeyError(error) ? 'foreign_key' : 'unexpected',
    errorName: error instanceof Error ? error.name : 'UnknownError',
    errorMessage:
      error instanceof Error && error.message ? error.message.slice(0, 500) : undefined,
    errorCode: readErrorCode(error),
  })
}

const logCronCounts = (task: string, counts: Record<string, number>): void => {
  console.info('[cron] task completed', { task, ...counts })
}

const scheduleTask = (
  name: string,
  pattern: string,
  task: () => Promise<void>,
): void => {
  const scheduled = cron.schedule(
    pattern,
    async () => {
      try {
        await task()
      } catch (error) {
        logCronError(name, error)
      }
    },
    { name, noOverlap: true },
  )
  scheduledTasks.push(scheduled)
}

/** Stop every task registered by this module. Call during graceful shutdown. */
export const stopCronTasks = (): void => {
  while (scheduledTasks.length > 0) {
    const scheduled = scheduledTasks.pop()
    if (!scheduled) continue
    try {
      void scheduled.stop()
    } catch (error) {
      logCronError('stopCronTasks', error)
    }
  }
}

export const deleteUnActiveCourseOfferingAndTeacher = async () => {
  scheduleTask('cleanup-inactive-records', CLEAN_UP_INACTIVE_PATTERN, async () => {
    const now = Date.now()
    const oneHourAgo = new Date(now - MIN_INACTIVE_AGE_MS)
    const sevenDaysAgo = new Date(now - MAX_INACTIVE_AGE_MS)

    let teachersDeleted = 0
    let offeringsDeleted = 0

    try {
      const deletedTeachers = await prisma.user.deleteMany({
        where: {
          role: Role.TEACHER,
          isEmailVerified: false,
          createdAt: { lt: oneHourAgo },
        },
      })
      teachersDeleted = deletedTeachers.count
    } catch (error) {
      // A remaining FK relation must not stop the offering cleanup below.
      logCronError('cleanup-inactive-records:teachers', error)
    }

    try {
      const deletedOfferings = await prisma.courseOffering.deleteMany({
        where: {
          isActive: false,
          // Bounded window: never delete arbitrarily old/unknown records.
          createdAt: { gte: sevenDaysAgo, lt: oneHourAgo },
          // No enrollments means no payments/payment attempts/results either.
          enrollments: { none: {} },
          routines: { none: {} },
        },
      })
      offeringsDeleted = deletedOfferings.count
    } catch (error) {
      logCronError('cleanup-inactive-records:courseOfferings', error)
    }

    logCronCounts('cleanup-inactive-records', {
      teachersDeleted,
      offeringsDeleted,
    })
  })
}

export const reindexCourseOfferingEmbedding = async () => {
  scheduleTask('reindex-course-offerings', REINDEX_PATTERN, async () => {
    const count = await reindexAllCourseOffering()
    logCronCounts('reindex-course-offerings', { reindexed: count })
  })
}
