import { Type } from "@sinclair/typebox";

export const ChapterMemoToolSchema = Type.Object({
  goal: Type.String({ minLength: 1, description: "One sentence naming the concrete change readers will see happen by the end of this chapter." }),
  body: Type.String({ minLength: 1, description: "Markdown. Start promptly inside the author's chosen events, preserve required causes and their order, then lay out the beats that lead to the visible result named in goal. Group beats into scenes where action and consequences belong together; play out consequential events and pass over routine steps. Do not require a fixed scene count or per-scene word figures. Put figures and continuity constraints in the notes." }),
  threadRefs: Type.Array(Type.String({ minLength: 1, description: "An existing thread or hook id from the supplied context." })),
});
