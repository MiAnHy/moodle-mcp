import { z } from 'zod';

const listEnvelope = <T extends z.ZodTypeAny>(itemSchema: T) =>
  z.object({
    items: z.array(itemSchema),
    count: z.number(),
  });

export const courseListOutputSchema = listEnvelope(
  z.object({
    id: z.number(),
    shortname: z.string().optional(),
    fullname: z.string().optional(),
    summary: z.string().optional(),
    progress: z.number().nullable().optional(),
    enrolledusercount: z.number().optional(),
  })
);

export const deadlineListOutputSchema = listEnvelope(
  z.object({
    id: z.number().optional(),
    name: z.string().optional(),
    courseid: z.number().optional(),
    modulename: z.string().optional(),
    timestart: z.number().optional(),
    due_date: z.string().optional(),
  })
);

export const gradeListOutputSchema = listEnvelope(
  z.object({
    itemname: z.string().optional(),
    itemmodule: z.string().optional(),
    grade: z.union([z.number(), z.string()]).nullable().optional(),
    grademax: z.number().optional(),
    percentage: z.string().optional(),
    feedback: z.string().optional(),
  })
);

export const courseContentOutputSchema = listEnvelope(
  z.object({
    id: z.number().optional(),
    name: z.string().optional(),
    summary: z.string().optional(),
    modules: z.array(z.record(z.string(), z.unknown())).optional(),
  })
);

export const announcementListOutputSchema = listEnvelope(
  z.object({
    id: z.number().optional(),
    discussion: z.number().optional(),
    subject: z.string().optional(),
    message: z.string().optional(),
    author: z.string().optional(),
    created: z.union([z.number(), z.string()]).optional(),
  })
);

export const quizListOutputSchema = listEnvelope(
  z.object({
    id: z.number(),
    course: z.number().optional(),
    name: z.string(),
    intro: z.string().optional(),
    timeopen: z.string().nullable().optional(),
    timeclose: z.string().nullable().optional(),
    timelimit_seconds: z.number().optional(),
    attempts_allowed: z.number().optional(),
  })
);

export const userListOutputSchema = listEnvelope(
  z.object({
    id: z.number(),
    username: z.string().optional(),
    fullname: z.string().optional(),
    email: z.string().optional(),
    roles: z.array(z.string()).optional(),
  })
);

export const submissionListOutputSchema = listEnvelope(
  z.object({
    userid: z.number().optional(),
    status: z.string().optional(),
    attemptnumber: z.number().optional(),
    text: z.string().optional(),
    files: z.array(z.record(z.string(), z.unknown())).optional(),
  })
);

export const studentSubmissionOutputSchema = z.object({
  assignmentid: z.number(),
  userid: z.number().optional(),
  status: z.string(),
  attemptnumber: z.number(),
  timemodified: z.union([z.number(), z.string()]).optional(),
  gradingstatus: z.string().optional(),
  graded: z.boolean(),
  grade_for_display: z.union([z.string(), z.number()]).nullable().optional(),
  submitted_text: z.string().optional(),
  files: z.array(z.record(z.string(), z.unknown())).optional(),
});

export const quizAttemptDataOutputSchema = z.object({
  attempt: z.record(z.string(), z.unknown()).optional(),
  nextpage: z.number().optional(),
  questions: z.array(z.record(z.string(), z.unknown())),
  warnings: z.array(z.record(z.string(), z.unknown())).optional(),
});

export const siteInfoOutputSchema = z.object({
  sitename: z.string().optional(),
  username: z.string().optional(),
  firstname: z.string().optional(),
  lastname: z.string().optional(),
  fullname: z.string().optional(),
  userid: z.number().optional(),
  siteurl: z.string().optional(),
  functions_count: z.number(),
  release: z.string().optional(),
  version: z.string().optional(),
});

export const functionSearchOutputSchema = listEnvelope(
  z.object({
    name: z.string(),
    description: z.string(),
    component: z.string().optional(),
    mutating: z.boolean(),
  })
);

export const functionDescribeOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  component: z.string().optional(),
  is_mutating: z.boolean(),
  parameters: z.unknown(),
  returns: z.unknown(),
});

export const mutationOrPreviewOutputSchema = z.object({
  preview: z.boolean().optional(),
  success: z.boolean().optional(),
  status: z.string().optional(),
  action: z.string().optional(),
  confirmation_token: z.string().optional(),
  expires_at: z.string().optional(),
  message: z.string().optional(),
});

export const executeFunctionOutputSchema = z.object({
  preview: z.boolean().optional(),
  status: z.string().optional(),
  action: z.string().optional(),
  confirmation_token: z.string().optional(),
  items: z.array(z.unknown()).optional(),
  count: z.number().optional(),
});

export const executeScriptOutputSchema = z.object({
  status: z.string(),
  output: z.unknown().optional(),
  logs: z.array(z.string()).optional(),
  plan_id: z.string().optional(),
  plan_hash: z.string().optional(),
  staged_mutations: z.array(z.record(z.string(), z.unknown())).optional(),
  executed_mutations_count: z.number().optional(),
  results: z.array(z.record(z.string(), z.unknown())).optional(),
});
