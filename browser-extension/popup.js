// The popup: is the engine reachable, how many sinks have been reported, and
// the one action that is easier from here than from the engine's own UI —
// "this page is the one I want in Repeater".

const dot = document.getElementById("dot");
const urlEl = document.getElementById("url");
const sinksEl = document.getElementById("sinks");
const queuedEl = document.getElementById("queued");
const messageEl = document.getElementById("message");
const sendButton = document.getElementById("send");
const optionsLink = document.getElementById("options");

/** @param {string} text */
async function show(text) {
	await chrome.storage.local.set({ lastMessage: text });
	messageEl.textContent = text;
}

async function refresh() {
	const status = await chrome.runtime.sendMessage({ type: "status" });
	if (status === undefined) return;
	urlEl.textContent = status.engineUrl;
	dot.classList.toggle("up", status.reachable === true);
	sinksEl.textContent = String(status.sinks);
	queuedEl.textContent = String(status.queued);
	const stored = await chrome.storage.local.get({ lastMessage: "" });
	messageEl.textContent = stored.lastMessage;
}

sendButton.addEventListener("click", async () => {
	sendButton.disabled = true;
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	const answer = await chrome.runtime.sendMessage({
		type: "send-to-repeater",
		url: tab?.url ?? "",
	});
	await show(answer?.text ?? "no answer from the engine");
	sendButton.disabled = false;
	await refresh();
});

optionsLink.addEventListener("click", () => {
	void chrome.runtime.openOptionsPage();
});

void refresh();
