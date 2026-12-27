export interface CommentFinding {
  line: number;
  text: string;
}

const CHAR_FLAG_WHITESPACE = 1;
const CHAR_FLAG_IDENT_START = 2;
const CHAR_FLAG_IDENT_PART = 4;
const CHAR_FLAG_DIGIT = 8;
const CHAR_FLAG_ALPHA = 16;

const ASCII_TABLE = new Uint8Array(128);
for (let code = 0; code < 128; code += 1) {
  if (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 11 ||
    code === 12 ||
    code === 13
  ) {
    ASCII_TABLE[code] |= CHAR_FLAG_WHITESPACE;
  }
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
    ASCII_TABLE[code] |=
      CHAR_FLAG_ALPHA | CHAR_FLAG_IDENT_START | CHAR_FLAG_IDENT_PART;
  }
  if (code === 95 || code === 36) {
    ASCII_TABLE[code] |= CHAR_FLAG_IDENT_START | CHAR_FLAG_IDENT_PART;
  }
  if (code >= 48 && code <= 57) {
    ASCII_TABLE[code] |= CHAR_FLAG_DIGIT | CHAR_FLAG_IDENT_PART;
  }
}

const REGEX_PREVIOUS_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "export",
  "default",
]);

function countLinesUpTo(sourceText: string, offset: number): number {
  let line = 1;
  let searchFrom = 0;
  while (searchFrom < offset) {
    const nextNewline = sourceText.indexOf("\n", searchFrom);
    if (nextNewline === -1 || nextNewline >= offset) {
      break;
    }
    line += 1;
    searchFrom = nextNewline + 1;
  }
  return line;
}

function isAllowedMachineDirective(commentText: string): boolean {
  return (
    commentText.startsWith("/// <reference") ||
    commentText.startsWith("// @ts-")
  );
}

export function findDisallowedComments(sourceText: string): CommentFinding[] {
  const findings: CommentFinding[] = [];
  const length = sourceText.length;
  const templateBraceDepths: number[] = [];

  let index = 0;
  let braceDepth = 0;
  let canStartRegex = true;

  const scanTemplateSegment = () => {
    while (index < length) {
      const code = sourceText.charCodeAt(index);
      if (code === 92) {
        index += 2;
        continue;
      }
      if (code === 96) {
        index += 1;
        canStartRegex = false;
        return;
      }
      if (code === 36 && sourceText.charCodeAt(index + 1) === 123) {
        index += 2;
        templateBraceDepths.push(braceDepth);
        braceDepth += 1;
        canStartRegex = true;
        return;
      }
      index += 1;
    }
  };

  while (index < length) {
    const code = sourceText.charCodeAt(index);

    if (code < 128 && (ASCII_TABLE[code] & CHAR_FLAG_WHITESPACE) !== 0) {
      index += 1;
      continue;
    }

    if (code === 34 || code === 39) {
      const quoteCode = code;
      index += 1;
      while (index < length) {
        const innerCode = sourceText.charCodeAt(index);
        if (innerCode === 92) {
          index += 2;
          continue;
        }
        if (innerCode === quoteCode) {
          index += 1;
          break;
        }
        index += 1;
      }
      canStartRegex = false;
      continue;
    }

    if (code === 96) {
      index += 1;
      scanTemplateSegment();
      continue;
    }

    if (code === 47) {
      const nextCode = sourceText.charCodeAt(index + 1);
      if (nextCode === 47) {
        const startIndex = index;
        const newlineIndex = sourceText.indexOf("\n", index + 2);
        index = newlineIndex === -1 ? length : newlineIndex;
        const commentText = sourceText.slice(startIndex, index);
        if (!isAllowedMachineDirective(commentText)) {
          findings.push({
            line: countLinesUpTo(sourceText, startIndex),
            text: commentText,
          });
        }
        continue;
      }
      if (nextCode === 42) {
        const startIndex = index;
        const closeIndex = sourceText.indexOf("*/", index + 2);
        index = closeIndex === -1 ? length : closeIndex + 2;
        const commentText = sourceText.slice(startIndex, index);
        if (!isAllowedMachineDirective(commentText)) {
          findings.push({
            line: countLinesUpTo(sourceText, startIndex),
            text: commentText,
          });
        }
        continue;
      }
      if (canStartRegex) {
        index += 1;
        let inCharacterClass = false;
        while (index < length) {
          const innerCode = sourceText.charCodeAt(index);
          if (innerCode === 92) {
            index += 2;
            continue;
          }
          if (innerCode === 91) {
            inCharacterClass = true;
            index += 1;
            continue;
          }
          if (innerCode === 93) {
            inCharacterClass = false;
            index += 1;
            continue;
          }
          if (innerCode === 47 && !inCharacterClass) {
            index += 1;
            while (index < length) {
              const flagCode = sourceText.charCodeAt(index);
              if (
                flagCode < 128 &&
                (ASCII_TABLE[flagCode] & CHAR_FLAG_ALPHA) !== 0
              ) {
                index += 1;
              } else {
                break;
              }
            }
            break;
          }
          if (innerCode === 10) {
            break;
          }
          index += 1;
        }
        canStartRegex = false;
        continue;
      }
      canStartRegex = true;
      index += 1;
      continue;
    }

    if (code === 123) {
      braceDepth += 1;
      canStartRegex = true;
      index += 1;
      continue;
    }

    if (code === 125) {
      braceDepth -= 1;
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        index += 1;
        scanTemplateSegment();
        continue;
      }
      canStartRegex = true;
      index += 1;
      continue;
    }

    if (code < 128 && (ASCII_TABLE[code] & CHAR_FLAG_IDENT_START) !== 0) {
      const startIndex = index;
      index += 1;
      while (index < length) {
        const innerCode = sourceText.charCodeAt(index);
        if (
          innerCode < 128 &&
          (ASCII_TABLE[innerCode] & CHAR_FLAG_IDENT_PART) !== 0
        ) {
          index += 1;
        } else {
          break;
        }
      }
      const word = sourceText.slice(startIndex, index);
      canStartRegex = REGEX_PREVIOUS_KEYWORDS.has(word);
      continue;
    }

    if (code < 128 && (ASCII_TABLE[code] & CHAR_FLAG_DIGIT) !== 0) {
      index += 1;
      while (index < length) {
        const innerCode = sourceText.charCodeAt(index);
        if (
          innerCode === 46 ||
          (innerCode < 128 &&
            (ASCII_TABLE[innerCode] & CHAR_FLAG_IDENT_PART) !== 0)
        ) {
          index += 1;
        } else {
          break;
        }
      }
      canStartRegex = false;
      continue;
    }

    if (code === 41 || code === 93) {
      canStartRegex = false;
      index += 1;
      continue;
    }

    canStartRegex = true;
    index += 1;
  }

  return findings;
}
