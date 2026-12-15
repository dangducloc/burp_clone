// Engine URL + bearer, stored as one pair in chrome.storage.local.

const DEFAULT_ENGINE = "http://127.0.0.1:8081";
const input = document.getElementById("engine");
const credential = document.getElementById("credential");
const saved = document.getElementById("saved");

const stored = await chrome.storage.local.get({
	engineUrl: DEFAULT_ENGINE,
	credential: "",
});
input.value = String(stored.engineUrl ?? DEFAULT_ENGINE);
credential.value = String(stored.credential ?? "");

document.getElementById("save").addEventListener("click", async () => {
	const value = input.value.trim().replace(/\/+$/, "");
	await chrome.storage.local.set({
		engineUrl: value === "" ? DEFAULT_ENGINE : value,
		credential: credential.value.trim(),
	});
	saved.textContent = "saved";
	setTimeout(() => {
		saved.textContent = "";
	}, 1500);
});
