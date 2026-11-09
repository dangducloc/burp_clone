// S1 spike chat: interactive REPL over the recorded traffic.
// Run: node chat.mjs            (interactive; S1_PROVIDER picks the backend)
//      node chat.mjs "question" (one-shot)

import { createInterface } from "node:readline/promises";
import { runQuestion } from "./agent.mjs";
import { makeProvider } from "./provider.mjs";

const provider = makeProvider();
console.log(
	`S1 chat — provider=${provider.name} model=${provider.model} (Ctrl+C to exit)`,
);

if (process.argv[2]) {
	const run = await runQuestion(provider, process.argv.slice(2).join(" "));
	console.log(run.answer);
	console.log(
		`\n[rounds=${run.rounds} toolCalls=${run.toolCalls.length} tokens=${run.promptTokens}+${run.completionTokens} toolOutput=${run.toolOutputBytes}B]`,
	);
} else {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	while (true) {
		const question = await rl.question("\nyou> ");
		if (question.trim() === "") continue;
		const run = await runQuestion(provider, question);
		console.log(`\nassistant> ${run.answer}`);
		console.log(
			`[rounds=${run.rounds} toolCalls=${run.toolCalls.length} tokens=${run.promptTokens}+${run.completionTokens} toolOutput=${run.toolOutputBytes}B]`,
		);
	}
}
