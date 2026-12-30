/**
 * Prosody (phoneme durations + F0) from the acoustic model of kome-tts, a
 * 64 KB network distilled from Irodori-TTS via chibi-tts. Only the part that
 * decides *how long* and *how high* is ported; the timbre outputs and the
 * vocoder are left out because the UTAU voice bank supplies the sound.
 *
 * Ported from kome-tts (`ios/engine/src/voice.rs`, `front.rs`) and
 * chibi-runtime (`layer1.rs`), Apache-2.0; the network layout is mame-tts's
 * (Apache-2.0). LICENSE, NOTICE and credits: demo/utautts/kome/.
 *
 * Changes from the originals: rewritten in TypeScript; only durations and F0
 * are computed; morae and accents come from koe's own text analysis; the decay
 * of phrase-final vowels is moved into the pause; the pace is slowed by a
 * constant. This file stays under Apache-2.0 (koe itself is AGPL-3.0-or-later).
 */

import type { HtsPhoneme, HtsProsodyFrames } from "./hts.js";
import type { FeatureFrame } from "./openjtalk_features.js";

const SAMPLE_RATE = 24000;
const FRAME_MS = (256 / SAMPLE_RATE) * 1000;
/** Outputs per frame; only the first (log F0 / 200 Hz) is used here. */
const OUT = 135;
/** Speaker "mio", the one kome-tts was distilled for. */
const SPEAKER = 1;
/** Slows kome-tts (a brisk reader) down to the pace of tohoku-f01, ~7 morae/s, so `speed` 1 means the same for both. */
const BASE_STRETCH = 1.12;
/**
 * kome-tts counts the decay of a phrase-final vowel (~90 ms down to silence)
 * as part of the vowel. UTAU units hold full level to their end, so the decay
 * is handed to the pause; otherwise every phrase end drags.
 */
const DECAY_MS = 90;
const MIN_FINAL_MS = 90;

const SYMBOLS =
	"<pad> <bos> <eos> <sp> <unk> _ ? ! a i u e o A I U E O k g s z t d n h b p m y r w f j v N cl sh ch ts ky gy hy by py my ny ry fy ty dy kw gw".split(
		" ",
	);
const SYMBOL_ID = new Map(SYMBOLS.map((symbol, id) => [symbol, id]));

// ── Kana → phones ───────────────────────────────────────────────────────────

const ROWS: [string, string][] = [
	["", "あいうえお"],
	["k", "かきくけこ"],
	["g", "がぎぐげご"],
	["s", "さ すせそ"],
	["z", "ざ ずぜぞ"],
	["t", "た  てと"],
	["d", "だ  でど"],
	["n", "なにぬねの"],
	["h", "はひ へほ"],
	["b", "ばびぶべぼ"],
	["p", "ぱぴぷぺぽ"],
	["m", "まみむめも"],
	["y", "や ゆ よ"],
	["r", "らりるれろ"],
	["w", "わ    "],
];
const KANA = new Map<string, [string, string]>([
	["し", ["sh", "i"]],
	["じ", ["j", "i"]],
	["ち", ["ch", "i"]],
	["ぢ", ["j", "i"]],
	["つ", ["ts", "u"]],
	["づ", ["z", "u"]],
	["ふ", ["f", "u"]],
	["を", ["", "o"]],
	["ゐ", ["", "i"]],
	["ゑ", ["", "e"]],
	["ゔ", ["v", "u"]],
	["ん", ["", "N"]],
	["っ", ["", "cl"]],
]);
for (const [consonant, row] of ROWS) {
	[...row].forEach((kana, i) => {
		if (kana !== " ") KANA.set(kana, [consonant, "aiueo"[i]]);
	});
}
const SMALL: Record<string, string> = {
	ぁ: "a",
	ぃ: "i",
	ぅ: "u",
	ぇ: "e",
	ぉ: "o",
	ゃ: "a",
	ゅ: "u",
	ょ: "o",
	ゎ: "a",
};
/** Consonant of an i-row kana before ゃゅょ/ぇ. */
const PALATAL: Record<string, string> = {
	き: "ky",
	ぎ: "gy",
	し: "sh",
	じ: "j",
	ち: "ch",
	ぢ: "j",
	に: "ny",
	ひ: "hy",
	び: "by",
	ぴ: "py",
	み: "my",
	り: "ry",
	ふ: "fy",
	て: "ty",
	で: "dy",
};
/** Consonant before a small vowel where it differs from the kana's own. */
const LABIAL: Record<string, string> = { う: "w", く: "kw", ぐ: "gw", い: "y" };

/** Phones of one mora; null when it is not kana the model knows. */
function phonesOf(
	mora: string,
	previous: string[] | undefined,
): string[] | null {
	if (mora === "ー") {
		const nucleus = previous?.[previous.length - 1];
		return nucleus && nucleus !== "cl" ? [nucleus] : null;
	}
	const [head, small] = [...mora];
	const base = KANA.get(head);
	if (!base) return SMALL[head] && !small ? [SMALL[head]] : null;
	let [consonant, vowel] = base;
	if (small) {
		if (!SMALL[small]) return null;
		vowel = SMALL[small];
		const palatal =
			"ゃゅょ".includes(small) ||
			(small === "ぇ" && base[1] === "i" && head !== "い");
		if (palatal) consonant = PALATAL[head] ?? consonant;
		else consonant = LABIAL[head] ?? consonant;
	}
	return consonant ? [consonant, vowel] : [vowel];
}

// ── Morae + accents → symbols ───────────────────────────────────────────────

const VOICELESS = new Set("k s t h p f sh ch ts ky hy py fy ty kw".split(" "));
const FRICATIVES = new Set("s sh h f hy fy".split(" "));

interface Mora {
	phones: string[];
	/** 1 low, 2 high, 3 high with the fall after it. */
	pitch: number;
	/** Symbol between this mora and the next ("" inside a phrase). */
	after: "" | "<sp>" | "_" | "?" | "!";
}

/** Tokyo accent pattern of one accent phrase; `nucleus` 0 = flat. */
function phrasePitch(length: number, nucleus: number): number[] {
	return Array.from({ length }, (_, j) => {
		const position = j + 1;
		if (position === nucleus) return 3;
		if (nucleus === 1 || position === 1) return 1;
		return nucleus === 0 || nucleus > length || position < nucleus ? 2 : 1;
	});
}

function moraeOf(text: string, features: FeatureFrame[]): Mora[] | null {
	const morae: Mora[] = [];
	let f = 0;
	while (f < features.length) {
		if (features[f].pause) {
			if (morae.length > 0) morae[morae.length - 1].after = "_";
			f++;
			continue;
		}
		let end = f + 1;
		while (
			end < features.length &&
			!features[end].pause &&
			!features[end].accent_phrase_start
		)
			end++;
		const pitch = phrasePitch(end - f, features[f].accent_nucleus ?? 0);
		const last = morae[morae.length - 1];
		if (last && last.after === "") last.after = "<sp>";
		for (let k = f; k < end; k++) {
			const phones = phonesOf(
				features[k].mora,
				morae[morae.length - 1]?.phones,
			);
			if (!phones) return null;
			morae.push({ phones, pitch: pitch[k - f], after: "" });
		}
		f = end;
	}
	if (morae.length === 0) return null;
	const trailing = /[^\p{L}\p{N}_]*$/u.exec(text.normalize("NFKC").trim())?.[0];
	morae[morae.length - 1].after = !trailing
		? ""
		: trailing.includes("?")
			? "?"
			: trailing.includes("!")
				? "!"
				: "_";
	devoice(morae);
	return morae;
}

/** Upper-case the /i/ and /u/ that Tokyo speech devoices, as kome-tts was trained on. */
function devoice(morae: Mora[]): void {
	const nucleus = (m: Mora) => m.phones[m.phones.length - 1];
	const onset = (m: Mora) => (m.phones.length > 1 ? m.phones[0] : "");
	const closes = (k: number) =>
		k === morae.length - 1 || /^[_?!]$/.test(morae[k].after);
	const candidate = (m: Mora) =>
		(nucleus(m) === "i" || nucleus(m) === "u") && VOICELESS.has(onset(m));
	const can = (k: number) => {
		const m = morae[k];
		if (closes(k)) return onset(m) === "s" && nucleus(m) === "u";
		const next = morae[k + 1];
		return (
			m.pitch !== 3 && nucleus(next) !== "cl" && VOICELESS.has(onset(next))
		);
	};
	const done = new Set<number>();
	for (let k = 0; k < morae.length; k++) {
		if (!candidate(morae[k]) || done.has(k - 1) || !can(k)) continue;
		const next = morae[k + 1];
		if (
			next &&
			!closes(k) &&
			FRICATIVES.has(onset(next)) &&
			candidate(next) &&
			can(k + 1)
		) {
			// Two in a row: the second one is devoiced.
			done.add(++k);
			continue;
		}
		done.add(k);
	}
	for (const k of done) {
		const { phones } = morae[k];
		phones[phones.length - 1] = phones[phones.length - 1].toUpperCase();
	}
}

// ── Network ─────────────────────────────────────────────────────────────────

function half(bits: number): number {
	const exponent = (bits >> 10) & 31;
	const fraction = bits & 1023;
	const value = exponent
		? 2 ** (exponent - 15) * (1 + fraction / 1024)
		: 2 ** -14 * (fraction / 1024);
	return bits >> 15 ? -value : value;
}

/** Each row divided by its root mean square. */
function normalizeRows(x: Float32Array, d: number): Float32Array {
	const out = new Float32Array(x.length);
	for (let row = 0; row < x.length; row += d) {
		let sum = 0;
		for (let j = 0; j < d; j++) sum += x[row + j] * x[row + j];
		const scale = 1 / Math.sqrt(sum / d + 1.2e-7);
		for (let j = 0; j < d; j++) out[row + j] = x[row + j] * scale;
	}
	return out;
}

/** (n, k) × (k, m). */
function matmul(
	a: Float32Array,
	k: number,
	b: Float32Array,
	m: number,
): Float32Array {
	const n = a.length / k;
	const out = new Float32Array(n * m);
	for (let i = 0; i < n; i++) {
		for (let j = 0; j < k; j++) {
			const x = a[i * k + j];
			if (x === 0) continue;
			for (let q = 0, o = i * m, w = j * m; q < m; q++)
				out[o + q] += x * b[w + q];
		}
	}
	return out;
}

const REQUIRED =
	"tok pit v1 v2 pos dur durb out outb mean std enc.g enc.b dec.g dec.b".split(
		" ",
	);

export interface KomeFramesOptions {
	/** Speaking rate, same scale as the HTS voice (1 ≈ 7 morae/s). Default 1. */
	speed?: number;
}

/**
 * kome-tts as a prosody source. `frames()` returns the same shape as the
 * jpreprocess `analyze_prosody`, so it goes straight into `alignHtsProsody`.
 *
 * ```ts
 * const kome = KomeProsody.load(await fetchAssetBytes("./utautts/kome/kome-voice.bin"));
 * const frames = kome.frames(text, features, { speed: style.speed });
 * const prosody = frames && alignHtsProsody(frames, features);
 * ```
 */
export class KomeProsody {
	private constructor(
		private readonly d: number,
		private readonly expanded: number,
		private readonly encoder: [blocks: number, loops: number],
		private readonly decoder: [blocks: number, loops: number],
		private readonly weights: Map<string, Float32Array>,
	) {}

	/** Parse `kome-voice.bin`. Throws when the file is not one. */
	static load(bytes: Uint8Array): KomeProsody {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const headerLength = view.getUint32(0, true);
		const header = JSON.parse(
			new TextDecoder().decode(bytes.subarray(4, 4 + headerLength)),
		) as {
			cfg: Record<"d" | "ex" | "eb" | "el" | "db" | "dl", number>;
			t: [name: string, shape: number[], bits: number, axis: number][];
		};
		let at = 4 + headerLength;
		const halves = (count: number): Float32Array => {
			const out = new Float32Array(count);
			for (let i = 0; i < count; i++, at += 2)
				out[i] = half(view.getUint16(at, true));
			return out;
		};
		const weights = new Map<string, Float32Array>();
		for (const [name, shape, bits, axis] of header.t) {
			const size = shape.reduce((a, b) => a * b, 1);
			if (bits === 16) {
				weights.set(name, halves(size));
				continue;
			}
			// Quantised: one scale per slice along `axis`, then packed `bits`-bit integers.
			const count = size / shape[axis];
			const scales = halves(count);
			const perRow = size / shape[0];
			const levels = (1 << bits) - 1;
			const values = new Float32Array(size);
			for (let i = 0; i < size; i++) {
				const bit = i * bits;
				const word =
					bytes[at + (bit >> 3)] | ((bytes[at + (bit >> 3) + 1] ?? 0) << 8);
				values[i] =
					(((word >> (bit & 7)) & levels) - levels / 2) *
					scales[axis > 0 ? Math.floor(i / perRow) : i % count];
			}
			at += Math.ceil((size * bits) / 8);
			weights.set(name, values);
		}
		if (at > bytes.length || REQUIRED.some((name) => !weights.has(name)))
			throw new Error("kome voice: the file is broken");
		const { d, ex, eb, el, db, dl } = header.cfg;
		return new KomeProsody(d, Math.trunc(d * ex), [eb, el], [db, dl], weights);
	}

	/**
	 * Durations and F0 of a sentence whose morae, accents and pauses are
	 * `features` (from `openjtalkAnalyze`); `text` only decides the final mark
	 * (？ ！ 。). Null when a mora is outside the model's kana; use another
	 * prosody source then.
	 */
	frames(
		text: string,
		features: FeatureFrame[],
		options: KomeFramesOptions = {},
	): HtsProsodyFrames | null {
		const morae = moraeOf(text, features);
		if (!morae) return null;
		const symbols = ["<bos>"];
		const pitch = [0];
		for (const mora of morae) {
			for (const phone of mora.phones) {
				symbols.push(phone);
				pitch.push(mora.pitch);
			}
			if (mora.after) {
				symbols.push(mora.after);
				pitch.push(0);
			}
		}
		symbols.push("<eos>");
		pitch.push(0);
		const { counts, f0 } = this.acoustic(
			symbols.map((s) => SYMBOL_ID.get(s) as number),
			pitch,
		);

		const phonemes: HtsPhoneme[] = [];
		let n = 0;
		symbols.forEach((symbol, i) => {
			const duration = counts[i] * FRAME_MS;
			if (symbol === "<sp>") {
				phonemes[phonemes.length - 1].duration_ms += duration;
			} else {
				const phone =
					symbol === "<bos>" || symbol === "<eos>"
						? "sil"
						: /^[_?!]$/.test(symbol)
							? "pau"
							: symbol;
				// The model gives an F0 everywhere; silence and devoiced vowels have none.
				if (phone === "sil" || phone === "pau" || /^[IU]$/.test(phone))
					f0.fill(0, n, n + counts[i]);
				phonemes.push({ phone, start_ms: n * FRAME_MS, duration_ms: duration });
			}
			n += counts[i];
		});
		for (let i = 0; i + 1 < phonemes.length; i++) {
			const phoneme = phonemes[i];
			const next = phonemes[i + 1];
			const silent = (p: HtsPhoneme) => p.phone === "pau" || p.phone === "sil";
			if (silent(phoneme) || !silent(next)) continue;
			const cut = Math.min(
				DECAY_MS,
				Math.max(0, phoneme.duration_ms - MIN_FINAL_MS),
			);
			phoneme.duration_ms -= cut;
			next.start_ms -= cut;
			next.duration_ms += cut;
			f0.fill(
				0,
				Math.ceil(next.start_ms / FRAME_MS),
				Math.floor((next.start_ms + next.duration_ms) / FRAME_MS),
			);
		}

		const stretch = BASE_STRETCH / (options.speed ?? 1);
		return {
			frame_ms: FRAME_MS * stretch,
			sample_rate: SAMPLE_RATE,
			phonemes: phonemes.map((p) => ({
				phone: p.phone,
				start_ms: p.start_ms * stretch,
				duration_ms: p.duration_ms * stretch,
			})),
			f0_hz: Array.from(f0),
		};
	}

	private weight(name: string): Float32Array {
		const w = this.weights.get(name);
		if (!w) throw new Error(`kome voice: missing ${name}`);
		return w;
	}

	/** Frames per symbol, and F0 in Hz per frame. */
	private acoustic(
		ids: number[],
		pitch: number[],
	): { counts: number[]; f0: Float32Array } {
		const d = this.d;
		const tok = this.weight("tok");
		const pit = this.weight("pit");
		const v1 = this.weight("v1");
		const v2 = this.weight("v2");
		const pos = this.weight("pos");
		const embedded = new Float32Array(ids.length * d);
		ids.forEach((id, i) => {
			for (let j = 0; j < d; j++)
				embedded[i * d + j] =
					tok[id * d + j] + pit[pitch[i] * d + j] + v1[SPEAKER * d + j];
		});
		const encoded = this.flow("enc", this.encoder, normalizeRows(embedded, d));

		const raw = matmul(encoded, d, this.weight("dur"), 2);
		const durb = this.weight("durb");
		const counts = ids.map((id, i) => {
			// Pauses and phrase marks are optional; phones always sound.
			const on =
				id === 1 || id === 2 || id >= 8 || raw[i * 2 + 1] + durb[1] > 0;
			if (!on) return 0;
			const log = Math.min(6, Math.max(0, raw[i * 2] + durb[0]));
			return Math.max(1, Math.round(Math.expm1(log)));
		});

		const total = counts.reduce((a, b) => a + b, 0);
		const x = new Float32Array(total * d);
		let row = 0;
		counts.forEach((count, i) => {
			for (let k = 0; k < count; k++, row += d) {
				const r = (k + 0.5) / count;
				const place = [
					r,
					1 - r,
					Math.log1p(count) / 4,
					Math.min(k, count - 1 - k, 8) / 8,
				];
				for (let j = 0; j < d; j++) {
					let sum = encoded[i * d + j] + v2[SPEAKER * d + j];
					for (let q = 0; q < 4; q++) sum += place[q] * pos[q * d + j];
					x[row + j] = sum;
				}
			}
		});
		const decoded = this.flow("dec", this.decoder, normalizeRows(x, d));
		const out = this.weight("out");
		const bias = this.weight("outb")[0];
		const std = this.weight("std")[0];
		const mean = this.weight("mean")[0];
		const f0 = new Float32Array(total);
		for (let t = 0; t < total; t++) {
			let sum = bias;
			for (let j = 0; j < d; j++) sum += decoded[t * d + j] * out[j * OUT];
			f0[t] = Math.min(1100, Math.max(50, 200 * Math.exp(sum * std + mean)));
		}
		return { counts, f0 };
	}

	/** Residual blocks (dilated depthwise conv → ReLU MLP), the same few weights looped. */
	private flow(
		name: "enc" | "dec",
		[blocks, loops]: [number, number],
		input: Float32Array,
	): Float32Array {
		const d = this.d;
		const expanded = this.expanded;
		const gain = this.weight(`${name}.g`);
		const bias = this.weight(`${name}.b`);
		const h = input.slice();
		const n = h.length / d;
		for (let t = 0; t < blocks * loops; t++) {
			const block = t % blocks;
			const dilation = 1 << (Math.floor(t / blocks) % 3);
			const r = normalizeRows(h, d);
			for (let i = 0; i < r.length; i++) {
				const j = i % d;
				r[i] = r[i] * gain[t * d + j] + bias[t * d + j];
			}
			const kernel = this.weight(`${name}.dw.${block}`);
			const y = new Float32Array(n * d);
			for (let i = 0; i < n; i++) {
				for (let k = 0; k < 7; k++) {
					const s = i + (k - 3) * dilation;
					if (s < 0 || s >= n) continue;
					for (let j = 0; j < d; j++)
						y[i * d + j] += r[s * d + j] * kernel[j * 7 + k];
				}
			}
			const a = matmul(y, d, this.weight(`${name}.w1.${block}`), expanded);
			for (let i = 0; i < a.length; i++) if (a[i] < 0) a[i] = 0;
			const back = matmul(a, expanded, this.weight(`${name}.w2.${block}`), d);
			for (let i = 0; i < h.length; i++) h[i] += back[i];
		}
		return normalizeRows(h, d);
	}
}
