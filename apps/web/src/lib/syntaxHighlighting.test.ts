import { getFiletypeFromFileName } from "@pierre/diffs";
import { expect, it } from "vite-plus/test";

import { getSyntaxHighlighterPromise } from "./syntaxHighlighting";
import { DIFF_THEME_NAMES } from "./diffRendering";

it.each(["src", "SRC", "4gl", "4GL", "adx", "ADX", "x3", "X3"])(
  "highlights TRT/ZDEMO.%s as Sage X3",
  (extension) => {
    expect(getFiletypeFromFileName(`TRT/ZDEMO.${extension}`)).toBe("sage-x3");
  },
);

it.each(["sage-x3", "x3", "4gl", "sage-x3-4gl", "adonix"])(
  "highlights Sage X3 in %s",
  async (language) => {
    const highlighter = await getSyntaxHighlighterPromise(language);
    const code =
      '$ACTION\nLocal Char MESSAGE(80)\nIf fstat = 0\n  MESSAGE = "Hello" # comment\nEndif';
    for (const theme of Object.values(DIFF_THEME_NAMES)) {
      const { tokens } = highlighter.codeToTokens(code, { lang: language, theme });
      expect(tokens.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(
        code,
      );
      expect(new Set(tokens.flat().map((token) => token.color)).size).toBeGreaterThan(3);
    }
  },
);
