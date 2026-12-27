interface CompiledPattern {
  matchAllUrls: boolean;
  schemeCode: 0 | 1 | 2;
  hostKind: "any" | "exact" | "subdomain";
  hostValue: string;
  pathKind: "any" | "exact" | "prefix" | "regex";
  pathValue: string;
  pathRegex: RegExp | null;
}

const compiledPatternCache = new Map<string, CompiledPattern | null>();

function escapeRegexSegment(segment: string): string {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileChromePattern(pattern: string): CompiledPattern | null {
  const cached = compiledPatternCache.get(pattern);
  if (cached !== undefined) {
    return cached;
  }

  let compiled: CompiledPattern | null = null;
  if (pattern === "<all_urls>") {
    compiled = {
      matchAllUrls: true,
      schemeCode: 0,
      hostKind: "any",
      hostValue: "",
      pathKind: "any",
      pathValue: "",
      pathRegex: null,
    };
  } else {
    const patternMatch = pattern.match(/^(\*|https?):\/\/([^/]*)(\/.*)$/);
    if (patternMatch) {
      const [, schemePattern, rawHostPattern, pathPattern] = patternMatch;
      const schemeCode: 0 | 1 | 2 =
        schemePattern === "*" ? 0 : schemePattern === "http" ? 1 : 2;
      const normalizedHostPattern = rawHostPattern.toLowerCase();
      let hostKind: "any" | "exact" | "subdomain" = "exact";
      let hostValue = normalizedHostPattern;
      if (normalizedHostPattern === "*") {
        hostKind = "any";
        hostValue = "";
      } else if (normalizedHostPattern.startsWith("*.")) {
        hostKind = "subdomain";
        hostValue = normalizedHostPattern.slice(2);
      }

      let pathKind: "any" | "exact" | "prefix" | "regex";
      let pathValue = pathPattern;
      let pathRegex: RegExp | null = null;
      if (pathPattern === "/*") {
        pathKind = "any";
        pathValue = "";
      } else {
        const starIndex = pathPattern.indexOf("*");
        if (starIndex === -1) {
          pathKind = "exact";
        } else if (starIndex === pathPattern.length - 1) {
          pathKind = "prefix";
          pathValue = pathPattern.slice(0, starIndex);
        } else {
          pathKind = "regex";
          const escaped = pathPattern
            .split("*")
            .map(escapeRegexSegment)
            .join(".*");
          pathRegex = new RegExp(`^${escaped}$`);
        }
      }

      compiled = {
        matchAllUrls: false,
        schemeCode,
        hostKind,
        hostValue,
        pathKind,
        pathValue,
        pathRegex,
      };
    }
  }

  compiledPatternCache.set(pattern, compiled);
  return compiled;
}

function asciiLowerCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function hostEqualsIgnoreCase(
  source: string,
  start: number,
  end: number,
  expectedLower: string,
): boolean {
  const expectedLength = expectedLower.length;
  if (end - start !== expectedLength) {
    return false;
  }
  for (let offset = 0; offset < expectedLength; offset += 1) {
    if (
      asciiLowerCode(source.charCodeAt(start + offset)) !==
      expectedLower.charCodeAt(offset)
    ) {
      return false;
    }
  }
  return true;
}

function hostMatchesSubdomainIgnoreCase(
  source: string,
  start: number,
  end: number,
  baseDomainLower: string,
): boolean {
  const hostLength = end - start;
  const baseLength = baseDomainLower.length;
  if (hostLength === baseLength) {
    return hostEqualsIgnoreCase(source, start, end, baseDomainLower);
  }
  if (hostLength <= baseLength + 1) {
    return false;
  }
  const dotIndex = end - baseLength - 1;
  if (source.charCodeAt(dotIndex) !== 46) {
    return false;
  }
  for (let offset = 0; offset < baseLength; offset += 1) {
    if (
      asciiLowerCode(source.charCodeAt(dotIndex + 1 + offset)) !==
      baseDomainLower.charCodeAt(offset)
    ) {
      return false;
    }
  }
  return true;
}

function pathMatches(
  urlString: string,
  pathStart: number,
  hashIndex: number,
  compiled: CompiledPattern,
): boolean {
  if (compiled.pathKind === "any") {
    return true;
  }
  const tailLength = hashIndex - pathStart;
  const needsLeadingSlash =
    tailLength === 0 || urlString.charCodeAt(pathStart) === 63;

  if (compiled.pathKind === "prefix") {
    const prefix = compiled.pathValue;
    const prefixLength = prefix.length;
    if (needsLeadingSlash) {
      if (prefixLength === 0) {
        return true;
      }
      if (prefix.charCodeAt(0) !== 47) {
        return false;
      }
      if (tailLength < prefixLength - 1) {
        return false;
      }
      for (let offset = 1; offset < prefixLength; offset += 1) {
        if (
          urlString.charCodeAt(pathStart + offset - 1) !==
          prefix.charCodeAt(offset)
        ) {
          return false;
        }
      }
      return true;
    }
    if (tailLength < prefixLength) {
      return false;
    }
    for (let offset = 0; offset < prefixLength; offset += 1) {
      if (
        urlString.charCodeAt(pathStart + offset) !== prefix.charCodeAt(offset)
      ) {
        return false;
      }
    }
    return true;
  }

  const pathAndSearch =
    tailLength === 0
      ? "/"
      : needsLeadingSlash
        ? `/${urlString.slice(pathStart, hashIndex)}`
        : urlString.slice(pathStart, hashIndex);

  if (compiled.pathKind === "exact") {
    return pathAndSearch === compiled.pathValue;
  }
  return compiled.pathRegex?.test(pathAndSearch) ?? false;
}

function parseSchemeAndBounds(urlString: string): {
  schemeCode: 1 | 2;
  hostStart: number;
  hostEnd: number;
  pathStart: number;
  hashIndex: number;
} | null {
  const length = urlString.length;
  if (length < 11) {
    return null;
  }
  if (
    asciiLowerCode(urlString.charCodeAt(0)) !== 104 ||
    asciiLowerCode(urlString.charCodeAt(1)) !== 116 ||
    asciiLowerCode(urlString.charCodeAt(2)) !== 116 ||
    asciiLowerCode(urlString.charCodeAt(3)) !== 112
  ) {
    return null;
  }

  let schemeCode: 1 | 2;
  let colonIndex: number;
  const fifth = urlString.charCodeAt(4);
  if (fifth === 58) {
    schemeCode = 1;
    colonIndex = 4;
  } else if (asciiLowerCode(fifth) === 115 && urlString.charCodeAt(5) === 58) {
    schemeCode = 2;
    colonIndex = 5;
  } else {
    return null;
  }

  if (
    urlString.charCodeAt(colonIndex + 1) !== 47 ||
    urlString.charCodeAt(colonIndex + 2) !== 47
  ) {
    return null;
  }

  const authorityStart = colonIndex + 3;
  let hashIndex = length;
  let pathStart = -1;
  let lastAt = -1;

  for (let cursor = authorityStart; cursor < length; cursor += 1) {
    const code = urlString.charCodeAt(cursor);
    if (code === 35) {
      hashIndex = cursor;
      if (pathStart === -1) {
        pathStart = cursor;
      }
      break;
    }
    if (pathStart === -1) {
      if (code === 47 || code === 63) {
        pathStart = cursor;
      } else if (code === 64) {
        lastAt = cursor;
      } else if (code === 32 || code === 9) {
        return null;
      }
    }
  }

  if (pathStart === -1) {
    pathStart = hashIndex;
  }
  if (pathStart <= authorityStart) {
    return null;
  }

  const hostStart = lastAt === -1 ? authorityStart : lastAt + 1;
  if (hostStart >= pathStart) {
    return null;
  }

  let hostEnd = pathStart;
  if (urlString.charCodeAt(hostStart) === 91) {
    const closeBracket = urlString.indexOf("]", hostStart + 1);
    if (closeBracket === -1 || closeBracket >= pathStart) {
      return null;
    }
    hostEnd = closeBracket + 1;
  } else {
    for (let cursor = hostStart; cursor < pathStart; cursor += 1) {
      if (urlString.charCodeAt(cursor) === 58) {
        for (
          let portCursor = cursor + 1;
          portCursor < pathStart;
          portCursor += 1
        ) {
          const digit = urlString.charCodeAt(portCursor);
          if (digit < 48 || digit > 57) {
            return null;
          }
        }
        hostEnd = cursor;
        break;
      }
    }
  }

  if (hostEnd <= hostStart) {
    return null;
  }

  return { schemeCode, hostStart, hostEnd, pathStart, hashIndex };
}

export function matchesChromePattern(
  pattern: string,
  urlString: string,
): boolean {
  const compiled = compileChromePattern(pattern);
  if (!compiled) {
    return false;
  }
  const bounds = parseSchemeAndBounds(urlString);
  if (!bounds) {
    return false;
  }
  if (compiled.matchAllUrls) {
    return true;
  }
  if (compiled.schemeCode !== 0 && compiled.schemeCode !== bounds.schemeCode) {
    return false;
  }
  if (compiled.hostKind === "exact") {
    if (
      !hostEqualsIgnoreCase(
        urlString,
        bounds.hostStart,
        bounds.hostEnd,
        compiled.hostValue,
      )
    ) {
      return false;
    }
  } else if (
    compiled.hostKind === "subdomain" &&
    !hostMatchesSubdomainIgnoreCase(
      urlString,
      bounds.hostStart,
      bounds.hostEnd,
      compiled.hostValue,
    )
  ) {
    return false;
  }
  return pathMatches(urlString, bounds.pathStart, bounds.hashIndex, compiled);
}

export function matchesAnyPattern(
  patterns: readonly string[],
  urlString: string,
): boolean {
  const bounds = parseSchemeAndBounds(urlString);
  if (!bounds) {
    return false;
  }
  for (let index = 0; index < patterns.length; index += 1) {
    const compiled = compileChromePattern(patterns[index]);
    if (!compiled) {
      continue;
    }
    if (compiled.matchAllUrls) {
      return true;
    }
    if (
      compiled.schemeCode !== 0 &&
      compiled.schemeCode !== bounds.schemeCode
    ) {
      continue;
    }
    if (compiled.hostKind === "exact") {
      if (
        !hostEqualsIgnoreCase(
          urlString,
          bounds.hostStart,
          bounds.hostEnd,
          compiled.hostValue,
        )
      ) {
        continue;
      }
    } else if (
      compiled.hostKind === "subdomain" &&
      !hostMatchesSubdomainIgnoreCase(
        urlString,
        bounds.hostStart,
        bounds.hostEnd,
        compiled.hostValue,
      )
    ) {
      continue;
    }
    if (pathMatches(urlString, bounds.pathStart, bounds.hashIndex, compiled)) {
      return true;
    }
  }
  return false;
}
