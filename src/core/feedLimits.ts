export const feedLimits = {
	entryLimit: { min: 20, max: 2000, fallback: 200 },
	imageCacheMb: { min: 0, max: 2048, fallback: 100 },
	mediaCacheMb: { min: 0, max: 8192, fallback: 500 },
};

export function feedValue(key: keyof typeof feedLimits, raw: unknown): number {
	const { min, max, fallback } = feedLimits[key];
	const n = Math.floor(Number(raw));
	return Number.isFinite(n) && !(key === "entryLimit" && n === 0)
		? Math.max(min, Math.min(max, n)) : fallback;
}
