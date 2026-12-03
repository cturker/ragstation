import type { Request, Response } from "express";
import type { StageEvent } from "../rag.js";
import { auditErrorMessage, buildErrorReply } from "./errors.js";
import type { RequestContext } from "./requestContext.js";

/** Comment line sent while a request waits, so proxies and clients do not drop a quiet connection. */
const KEEP_ALIVE_INTERVAL_MS = 15000;

/** True when the client asked for the stage stream (`Accept: text/event-stream`). */
export function wantsStageStream(req: Request): boolean {
  return (req.get("accept") ?? "").toLowerCase().includes("text/event-stream");
}

export type StageStream = {
  stage(event: StageEvent): void;
  /** Last event: the normal JSON response body. Ends the stream. */
  result(body: unknown): void;
  /** Last event: the normal error envelope (buildErrorReply, the same as the errorHandler's). Ends the stream. */
  fail(error: unknown): void;
};

/**
 * Starts a Server-Sent Events response for retrieve/query: `stage` events while the request runs, then exactly one
 * `result` or `error` event. The status is 200 once the stream started; the error envelope carries the real status.
 */
export function openStageStream(res: Response): StageStream {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  res.locals.stageStream = true;

  const isOpen = () => !res.writableEnded && !res.destroyed;
  const send = (event: string, data: unknown) => {
    if (!isOpen()) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const keepAlive = setInterval(() => {
    if (isOpen()) res.write(": keep-alive\n\n");
  }, KEEP_ALIVE_INTERVAL_MS);
  keepAlive.unref();
  const end = () => {
    clearInterval(keepAlive);
    if (isOpen()) res.end();
  };
  res.on("close", () => clearInterval(keepAlive));

  return {
    stage(event) {
      send("stage", event);
    },
    result(body) {
      send("result", body);
      end();
    },
    fail(error) {
      const reply = buildErrorReply(error, res.locals.requestContext as RequestContext | undefined);
      // For the operational log: the request failed although the response status is 200.
      res.locals.errorCode = reply.body.code;
      res.locals.errorMessage = auditErrorMessage(reply.body.code, reply.body.message);
      res.locals.streamStatusCode = reply.statusCode;
      send("error", reply.body);
      end();
    },
  };
}
