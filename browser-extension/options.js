// Engine URL, stored in chrome.storage.local (the API port is not fixed).

const DEFAULT_ENGINE = "http://127.0.0.1:8081";
const input = document.getElementById("engine");
const saved = document.getElementById("saved");

const stored = await chrome.storage.local.get({ engineUrl: DEFAULT_ENGINE });
input.value = String(stored.engineUrl ?? DEFAULT_ENGINE);

document.getElementById("save").addEventListener("click", async () => {
	const value = input.value.trim().replace(/\/+$/, "");
	await chrome.storage.local.set({
		engineUrl: value === "" ? DEFAULT_ENGINE : value,
	});
	saved.textContent = "saved";
	setTimeout(() => {
		saved.textContent = "";
	}, 1500);
});
