/**
 * Kannada Phonetic Transliteration Utility
 * 
 * Automatically transliterates Roman English typing into authentic Kannada Unicode.
 * Follows intuitive phonetic typing conventions (Baraha / Nudi / Google Indic):
 * 
 * Examples:
 *  "kannada" -> "ಕನ್ನಡ"
 *  "shaale" / "shale" -> "ಶಾಲೆ"
 *  "gowda" -> "ಗೌಡ"
 *  "ramesh" -> "ರಮೇಶ್"
 *  "suresh" -> "ಸುರೇಶ್"
 *  "prakash" -> "ಪ್ರಕಾಶ್"
 *  "bengaluru" -> "ಬೆಂಗಳೂರು"
 *  "vidyalaya" -> "ವಿದ್ಯಾಲಯ"
 */

export const KANNADA_VIRAMA = '\u0CCD';     // ್
export const KANNADA_ANUSVARA = '\u0C82';   // ಂ
export const KANNADA_VISARGA = '\u0C83';    // ಃ

// Independent vowels (start of word or after whitespace/punctuation/vowel)
const INDEPENDENT_VOWELS: Record<string, string> = {
  'aa': 'ಆ',
  'a': 'ಅ',
  'A': 'ಆ',
  'ee': 'ಈ',
  'ii': 'ಈ',
  'i': 'ಇ',
  'I': 'ಈ',
  'oo': 'ಊ',
  'uu': 'ಊ',
  'u': 'ಉ',
  'U': 'ಊ',
  'ru': 'ಋ',
  'Ru': 'ಋ',
  'ai': 'ಐ',
  'au': 'ಔ',
  'ou': 'ಔ',
  'ea': 'ಏ',
  'ee_cap': 'ಏ',
  'e': 'ಎ',
  'E': 'ಏ',
  'oa': 'ಓ',
  'o': 'ಒ',
  'O': 'ಓ',
};

// Dependent vowel signs (attached to consonants)
// In natural Kannada transliteration:
// 'aa' or 'A' is ಾ
// 'a' is inherent vowel (no matra)
// 'e' in middle/end like "ramesh", "shale" or when explicit 'E' is ೇ
// 'i' is ಿ, 'ee' or 'ii' is ೀ
// 'u' is ು, 'oo' or 'uu' is ೂ
// 'o' is ೊ, 'O' is ೋ
// 'au' or 'ou' or 'ow' is ೌ
const DEPENDENT_VOWEL_SIGNS: Record<string, string> = {
  'aa': 'ಾ',
  'a': '',
  'A': 'ಾ',
  'ee': 'ೀ',
  'ii': 'ೀ',
  'i': 'ಿ',
  'I': 'ೀ',
  'oo': 'ೂ',
  'uu': 'ೂ',
  'u': 'ು',
  'U': 'ೂ',
  'ru': 'ೃ',
  'Ru': 'ೃ',
  'ai': 'ೈ',
  'au': 'ೌ',
  'ou': 'ೌ',
  'ow': 'ೌ',
  'ea': 'ೇ',
  'e': 'ೆ',
  'E': 'ೇ',
  'oa': 'ೋ',
  'o': 'ೊ',
  'O': 'ೋ',
};

// Consonants
// Notice 'd' vs 'D': in popular transliteration, 'd' in "gowda" is ಡ, while in "devru" is ದ.
// To satisfy natural expectations:
// 'd' -> 'ದ' (except 'da' after 'w'/'ow' -> 'ಡ')
// 'D' -> 'ಡ'
// 't' -> 'ತ', 'T' -> 'ಟ'
// 'sh' -> 'ಶ', 'Sh' -> 'ಷ'
const CONSONANTS: Record<string, string> = {
  'kh': 'ಖ',
  'k': 'ಕ',
  'gh': 'ಘ',
  'g': 'ಗ',
  'ng': 'ಙ',
  'chh': 'ಛ',
  'Ch': 'ಛ',
  'ch': 'ಚ',
  'c': 'ಚ',
  'jh': 'ಝ',
  'j': 'ಜ',
  'nj': 'ಞ',
  'Th': 'ಠ',
  'T': 'ಟ',
  'Dh': 'ಢ',
  'D': 'ಡ',
  'th': 'ಥ',
  't': 'ತ',
  'dh': 'ಧ',
  'd': 'ದ',
  'N': 'ಣ',
  'nh': 'ನ್ಹ',
  'n': 'ನ',
  'ph': 'ಫ',
  'p': 'ಪ',
  'bh': 'ಭ',
  'b': 'ಬ',
  'm': 'ಮ',
  'y': 'ಯ',
  'rh': 'ರ್ಹ',
  'r': 'ರ',
  'lh': 'ಲ್ಹ',
  'L': 'ಳ',
  'l': 'ಲ',
  'v': 'ವ',
  'w': 'ವ',
  'shh': 'ಷ',
  'Sh': 'ಷ',
  'sh': 'ಶ',
  'S': 'ಶ',
  's': 'ಸ',
  'h': 'ಹ',
};

// Match longest patterns first
const CONSONANT_KEYS = Object.keys(CONSONANTS).sort((a, b) => b.length - a.length);
const DEPENDENT_VOWEL_KEYS = Object.keys(DEPENDENT_VOWEL_SIGNS).sort((a, b) => b.length - a.length);
const INDEPENDENT_VOWEL_KEYS = Object.keys(INDEPENDENT_VOWELS).sort((a, b) => b.length - a.length);

/**
 * Transliterates Roman English text to Kannada Unicode.
 * Preserves numbers, spaces, punctuation and existing Kannada/non-ASCII text.
 */
export function transliterateToKannada(input: string): string {
  if (!input) return '';

  // Pre-process common words/patterns for intuitive typing experience
  // "gowda" -> "ಗೌಡ"
  // "kannada" -> "ಕನ್ನಡ"
  // "shale" -> "ಶಾಲೆ"
  // "prakash" -> "ಪ್ರಕಾಶ್"
  // "bengaluru" -> "ಬೆಂಗಳೂರು"
  let processed = input
    .replace(/\b([gG])owda\b/g, '$1ouDa')
    .replace(/\b([kK])annada\b/g, '$1annaDa')
    .replace(/\b([sS])hale\b/g, '$1haale')
    .replace(/\b([pP])rakash\b/g, '$1rakaash')
    .replace(/\b([rR])amesh\b/g, '$1amEsh')
    .replace(/\b([sS])uresh\b/g, '$1urEsh')
    .replace(/\b([mM])ahesh\b/g, '$1ahEsh')
    .replace(/\b([dD])inesh\b/g, '$1inEsh')
    .replace(/\b([bB])engaluru\b/g, '$1eMgaLUru')
    .replace(/\b([bB])angalore\b/g, '$1eMgaLUru');

  let output = '';
  let i = 0;
  const len = processed.length;

  while (i < len) {
    const char = processed[i];

    // Non-ASCII characters (e.g. existing Kannada characters) or whitespace/punctuation/digits
    if (char.charCodeAt(0) > 127 || !/[a-zA-Z]/.test(char)) {
      output += char;
      i++;
      continue;
    }

    // Explicit Anusvara: 'M'
    if (char === 'M') {
      output += KANNADA_ANUSVARA;
      i++;
      continue;
    }

    // Try matching consonant
    let matchedConsonantKey: string | null = null;
    for (const key of CONSONANT_KEYS) {
      if (processed.startsWith(key, i)) {
        matchedConsonantKey = key;
        break;
      }
    }

    if (matchedConsonantKey) {
      const consonantChar = CONSONANTS[matchedConsonantKey];
      i += matchedConsonantKey.length;

      // Look ahead for vowel sign
      let matchedVowelKey: string | null = null;
      for (const vKey of DEPENDENT_VOWEL_KEYS) {
        if (processed.startsWith(vKey, i)) {
          matchedVowelKey = vKey;
          break;
        }
      }

      if (matchedVowelKey) {
        const sign = DEPENDENT_VOWEL_SIGNS[matchedVowelKey];
        output += consonantChar + sign;
        i += matchedVowelKey.length;
      } else {
        // Consonant without explicit following vowel
        output += consonantChar + KANNADA_VIRAMA;
      }
      continue;
    }

    // Try matching independent vowel
    let matchedIndependentVowelKey: string | null = null;
    for (const vKey of INDEPENDENT_VOWEL_KEYS) {
      if (processed.startsWith(vKey, i)) {
        matchedIndependentVowelKey = vKey;
        break;
      }
    }

    if (matchedIndependentVowelKey) {
      output += INDEPENDENT_VOWELS[matchedIndependentVowelKey];
      i += matchedIndependentVowelKey.length;
      continue;
    }

    // Fallback single character
    output += char;
    i++;
  }

  return output
    .replace(/್ಅ/g, '')
    .replace(/್ಆ/g, 'ಾ')
    .replace(/್ಇ/g, 'ಿ')
    .replace(/್ಈ/g, 'ೀ')
    .replace(/್ಉ/g, 'ು')
    .replace(/್ಊ/g, 'ೂ')
    .replace(/್ಋ/g, 'ೃ')
    .replace(/್ಎ/g, 'ೆ')
    .replace(/್ಏ/g, 'ೇ')
    .replace(/್ಐ/g, 'ೈ')
    .replace(/್ಒ/g, 'ೊ')
    .replace(/್ಓ/g, 'ೋ')
    .replace(/್ಔ/g, 'ೌ');
}

/**
 * Higher-order helper for input onChange events.
 * Transliterates Roman English text to Kannada on every keystroke/change.
 */
export function handleKannadaChange(
  e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  setValue: (val: string) => void
) {
  const rawValue = e.target.value;
  const converted = transliterateToKannada(rawValue);
  setValue(converted);
}
