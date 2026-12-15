import type { OpenCodePluginContext } from "./bridge.js"
import { executeServerCommand, serverCommands } from "../runtime/server-commands.js"
import type { TaskfeedService } from "../runtime/service.js"
import { redact } from "../util/redact.js"

export async function registerServerCommands(ctx: OpenCodePluginContext, service: TaskfeedService): Promise<void> {
  await ctx.command.transform((editor) => {
    for (const [name, description] of Object.entries(serverCommands)) {
      editor.add({
        name,
        description,
        execute: async ({ prompt, sessionID, delivery }) => {
          let result: string
          try {
            result = await executeServerCommand(service, name, prompt.text ?? "")
          } catch (error) {
            result = `Taskfeed failed. ${error instanceof Error ? error.message : String(error)}`
          }
          await ctx.session.synthetic({ sessionID, text: redact(result), description, delivery, resume: false })
        },
      })
    }
  })
}
