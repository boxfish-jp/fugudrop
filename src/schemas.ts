import { z } from "@hono/zod-openapi";
import type { Message } from "./protocol.js";

export const FileMetaSchema = z
  .object({
    name: z.string(),
    stored: z.string(),
    size: z.number().int().nonnegative(),
    mime: z.string(),
  })
  .openapi("FileMeta");

export const TextMessageSchema = z
  .object({
    id: z.number().int().positive(),
    ts: z.number().finite().positive(),
    kind: z.literal("text"),
    text: z.string(),
  })
  .openapi("TextMessage");

export const FileMessageSchema = z
  .object({
    id: z.number().int().positive(),
    ts: z.number().finite().positive(),
    kind: z.literal("file"),
    file: FileMetaSchema,
  })
  .openapi("FileMessage");

export const MessageSchema = z.discriminatedUnion("kind", [TextMessageSchema, FileMessageSchema]).openapi("Message");

export const MessagePageSchema = z
  .object({
    messages: z.array(MessageSchema),
    lastId: z.number().int().nonnegative(),
    hasMore: z.boolean(),
  })
  .openapi("MessagePage");

export const ErrorSchema = z.object({ error: z.string() }).openapi("Error");

export const TextPostSchema = z
  .object({
    text: z.string().refine((value) => value.trim().length > 0, { message: "text must not be blank" }),
  })
  .openapi("TextPost");

export const MessageQuerySchema = z
  .object({
    after: z
      .string()
      .regex(/^\d+$/)
      .optional()
      .openapi({ param: { name: "after", in: "query" }, example: "10" }),
    before: z
      .string()
      .regex(/^\d+$/)
      .optional()
      .openapi({ param: { name: "before", in: "query" }, example: "20" }),
  })
  .refine((query) => query.after === undefined || query.before === undefined, {
    message: "after and before are exclusive",
  });

export const asMessage = (value: unknown): Message | null => {
  const parsed = MessageSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};
