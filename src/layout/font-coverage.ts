/**
 * Letters the editor's font files lack, by fontFamily: the editor (and the
 * export renderer) draw them with a fallback font, so a Czech heading in
 * Lilita One shows thin system letters for č, ř, and ů. Lilita One ships only
 * its Western European subset; Excalifont lacks Vietnamese letters and Nunito
 * Greek ones. Each set lists the letters of Latin Extended, Vietnamese, Greek,
 * and Cyrillic that Excalifont or Nunito have and the font lacks (CJK falls
 * back to Xiaolai by design, and scripts no bundled font covers to a system
 * font in every family). Generated from the editor's fonts
 * (@dwelle/excalidraw dist/prod/fonts); font-coverage.test.ts recomputes it
 * and fails when they change.
 */
const MISSING_LETTERS: Record<number, RegExp> = {
  // Excalifont
  5: new RegExp(
    `[${[
      "\u0138\u014a\u014b\u0181\u018a\u018f\u01a0\u01a1\u01af\u01b0\u01b3\u01b4\u01c4-",
      "\u01ce\u01d4\u01e5-\u01e7\u01e9-\u01eb\u01ef\u01fa\u01fb\u0200-\u0217\u021f\u0226-",
      "\u0228\u022a-\u022d\u0230-\u0233\u1e08\u1e09\u1e0c-\u1e0f\u1e14-\u1e17\u1e1c\u1e1d",
      "\u1e20\u1e21\u1e24\u1e25\u1e2a\u1e2b\u1e2e\u1e2f\u1e36\u1e37\u1e3a\u1e3b\u1e42-",
      "\u1e49\u1e4c-\u1e53\u1e5a\u1e5b\u1e5e-\u1e69\u1e6c-\u1e6f\u1e78-\u1e7b\u1e8e\u1e8f",
      "\u1e92\u1e93\u1e97\u1e9e\u1ea0-\u1ef1\u1ef4-\u1ef9\u046a\u046b\u048a-\u048f\u0492-",
      "\u04a5\u04a8-\u04d7\u04da-\u04e1\u04e4\u04e5\u04ea-\u04ed\u04f0-\u04ff",
    ].join("")}]`,
    "u",
  ),
  // Nunito
  6: new RegExp(
    `[${[
      "\u0133\u0386\u0388-\u038a\u038c\u038e-\u0393\u0395-\u03a1\u03a3-\u03a8\u03aa-\u03cf",
      "\u03d7",
    ].join("")}]`,
    "u",
  ),
  // Lilita One
  7: new RegExp(
    `[${[
      "\u0100-\u0130\u0132-\u0140\u0143-\u0151\u0154-\u015f\u0162-\u0177\u0179-\u017c\u0181",
      "\u018a\u018f\u01a0\u01a1\u01af\u01b0\u01b3\u01b4\u01c4-\u01ce\u01d4\u01e5-\u01e7",
      "\u01e9-\u01eb\u01ef\u01fa-\u021b\u021f\u0226-\u0228\u022a-\u022d\u0230-\u0233\u0237",
      "\u1e08\u1e09\u1e0c-\u1e0f\u1e14-\u1e17\u1e1c\u1e1d\u1e20\u1e21\u1e24\u1e25\u1e2a",
      "\u1e2b\u1e2e\u1e2f\u1e36\u1e37\u1e3a\u1e3b\u1e42-\u1e49\u1e4c-\u1e53\u1e5a\u1e5b",
      "\u1e5e-\u1e69\u1e6c-\u1e6f\u1e78-\u1e7b\u1e80-\u1e85\u1e8e\u1e8f\u1e92\u1e93\u1e97",
      "\u1e9e\u1ea0-\u1ef9\u0386\u0388-\u038a\u038c\u038e-\u0393\u0395-\u03a1\u03a3-\u03a8",
      "\u03aa-\u03cf\u03d7\u0400-\u045f\u0462\u0463\u046a\u046b\u0472-\u0475\u048a-\u04a5",
      "\u04a8-\u04ff",
    ].join("")}]`,
    "u",
  ),
  // Comic Shanns
  8: new RegExp(
    `[${[
      "\u0110\u0111\u0126\u0127\u0132\u0133\u0138\u013d-\u0140\u0149-\u014b\u0162\u0163",
      "\u0166\u0167\u0181\u018a\u018f\u0192\u01a0\u01a1\u01af\u01b0\u01b3\u01b4\u01c4-",
      "\u01ce\u01d4\u01e5-\u01e7\u01e9-\u01eb\u01ef\u01fa-\u0217\u021f\u0226-\u0228\u022a-",
      "\u022d\u0230-\u0233\u1e08\u1e09\u1e0c-\u1e0f\u1e14-\u1e17\u1e1c\u1e1d\u1e20\u1e21",
      "\u1e24\u1e25\u1e2a\u1e2b\u1e2e\u1e2f\u1e36\u1e37\u1e3a\u1e3b\u1e42-\u1e49\u1e4c-",
      "\u1e53\u1e5a\u1e5b\u1e5e-\u1e69\u1e6c-\u1e6f\u1e78-\u1e7b\u1e8e\u1e8f\u1e92\u1e93",
      "\u1e97\u1e9e\u1ea0-\u1ef1\u1ef4-\u1ef9\u0386\u0388-\u038a\u038c\u038e-\u0393\u0395-",
      "\u03a1\u03a3-\u03a8\u03aa-\u03ba\u03bc-\u03cf\u03d7\u0400-\u045f\u0462\u0463\u046a",
      "\u046b\u0472-\u0475\u048a-\u04a5\u04a8-\u04ff",
    ].join("")}]`,
    "u",
  ),
};

/** The letters of `text` that `fontFamily` has no glyph for, each once. */
export function findMissingLetters(text: string, fontFamily: number): string[] {
  const missing = MISSING_LETTERS[fontFamily];
  return missing ? [...new Set([...text].filter((char) => missing.test(char)))] : [];
}

/**
 * `preferred` when it draws every letter of `texts`, else Excalifont or
 * Nunito, whichever does (Excalifont first: it has the most).
 */
export function fontForText(preferred: number, texts: readonly string[]): number {
  const text = texts.join(" ");
  return (
    [preferred, 5, 6].find((fontFamily) => !findMissingLetters(text, fontFamily).length) ??
    preferred
  );
}
