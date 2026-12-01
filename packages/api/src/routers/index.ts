import { publicProcedure, router } from "../index";
import { assistantRouter } from "./assistant";
import { customersRouter } from "./customers";
import { flagsRouter } from "./flags";

export const appRouter = router({
  ping: publicProcedure.query(() => "pong"),
  assistant: assistantRouter,
  customers: customersRouter,
  flags: flagsRouter,
});

export type AppRouter = typeof appRouter;
