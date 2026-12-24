/**
 * Kannada Nudi (KaGaPa) Keyboard Transliteration Utility
 *
 * Maps standard Karnataka Nudi / KaGaPa keyboard keystrokes to Kannada Unicode.
 * Preserves existing Kannada Unicode characters (\u0C80-\u0CFF), digits, spaces, and punctuation.
 */

export const KANNADA_VIRAMA = '\u0CCD';     // ್
export const KANNADA_ANUSVARA = '\u0C82';   // ಂ
export const KANNADA_VISARGA = '\u0C83';    // ಃ

// Nudi (KaGaPa) independent vowels
const NUDI_VOWELS: Record<string, string> = {
  a: 'ಅ',
  A: 'ಆ',
  i: 'ಇ',
  I: 'ಈ',
  u: 'ಉ',
  U: 'ಊ',
  R: 'ಋ',
  e: 'ಎ',
  E: 'ಏ',
  Y: 'ಐ',
  o: 'ಒ',
  O: 'ಓ',
  V: 'ಔ',
};

// Nudi (KaGaPa) dependent vowel signs (matras)
const NUDI_MATRAS: Record<string, string> = {
  a: '',
  A: 'ಾ',
  i: 'ಿ',
  I: 'ೀ',
  u: 'ು',
  U: 'ೂ',
  R: 'ೃ',
  e: 'ೆ',
  E: 'ೇ',
  Y: 'ೈ',
  o: 'ೊ',
  O: 'ೋ',
  V: 'ೌ',
};

// Nudi (KaGaPa) consonants
const NUDI_CONSONANTS: Record<string, string> = {
  k: 'ಕ',
  K: 'ಖ',
  g: 'ಗ',
  G: 'ಘ',
  Z: 'ಙ',
  c: 'ಚ',
  C: 'ಛ',
  j: 'ಜ',
  J: 'ಝ',
  z: 'ಞ',
  q: 'ಟ',
  Q: 'ಠ',
  w: 'ಡ',
  W: 'ಢ',
  N: 'ಣ',
  t: 'ತ',
  T: 'ಥ',
  d: 'ದ',
  D: 'ಧ',
  n: 'ನ',
  p: 'ಪ',
  P: 'ಫ',
  b: 'ಬ',
  B: 'ಭ',
  m: 'ಮ',
  y: 'ಯ',
  r: 'ರ',
  l: 'ಲ',
  v: 'ವ',
  S: 'ಶ',
  x: 'ಷ',
  s: 'ಸ',
  h: 'ಹ',
  L: 'ಳ',
};

const NUDI_SIGNS: Record<string, string> = {
  M: KANNADA_ANUSVARA,
  H: KANNADA_VISARGA,
  f: KANNADA_VIRAMA,
};

function isKannadaConsonant(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 0x0c95 && code <= 0x0cb9;
}

/**
 * Converts Nudi (KaGaPa) keystrokes to Kannada Unicode.
 * Preserves already-composed Kannada Unicode, numbers, spaces, and punctuation.
 */
export function transliterateToKannada(input: string): string {
  if (!input) return '';

  let output = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    // Preserve existing Kannada Unicode, digits, whitespace, and punctuation
    if (/[\u0C80-\u0CFF0-9\s.,\/\-()'"!?:;@#$%&*+=\[\]{}]/.test(ch)) {
      output += ch;
      continue;
    }

    if (NUDI_SIGNS[ch]) {
      output += NUDI_SIGNS[ch];
      continue;
    }

    if (NUDI_CONSONANTS[ch]) {
      output += NUDI_CONSONANTS[ch];
      continue;
    }

    if (NUDI_VOWELS[ch] !== undefined) {
      const prevChar = output.length > 0 ? output[output.length - 1] : '';
      if (isKannadaConsonant(prevChar)) {
        output += NUDI_MATRAS[ch];
      } else {
        output += NUDI_VOWELS[ch];
      }
      continue;
    }

    output += ch;
  }

  return output;
}

/**
 * Higher-order helper for input onChange events.
 * Converts Nudi (KaGaPa) keystrokes to Kannada Unicode on every keystroke/change.
 */
export function handleKannadaChange(
  e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  setValue: (val: string) => void
) {
  const rawValue = e.target.value;
  const converted = transliterateToKannada(rawValue);
  setValue(converted);
}
