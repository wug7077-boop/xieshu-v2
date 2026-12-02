// Project the few JSON members used by transcript classification. The input
// factory supplies decoded chunks for byte ranges relative to this record.
export const ARRAY_RANGE = Symbol('transcript array');

class JsonCursor {
  constructor(chunks) {
    this.chunks = chunks[Symbol.iterator]();
    this.chunk = '';
    this.index = 0;
    this.offset = 0;
  }

  peek() {
    while (this.index === this.chunk.length) {
      const next = this.chunks.next();
      if (next.done) return '';
      this.offset += Buffer.byteLength(this.chunk);
      this.chunk = next.value;
      this.index = 0;
    }
    return this.chunk[this.index];
  }

  position() {
    return this.offset + Buffer.byteLength(this.chunk.slice(0, this.index));
  }

  whitespace() {
    while (/[ \t\r\n]/.test(this.peek())) this.index++;
  }

  take(expected) {
    if (this.peek() !== expected) throw new SyntaxError('Unexpected transcript token');
    this.index++;
  }

  string(limit) {
    this.take('"');
    let prefix = '';
    let full = limit === 0;
    const append = part => {
      if (full) return;
      // Bound the slice before concatenation, including for a chunk-sized run.
      prefix += part.slice(0, limit - prefix.length);
      if (Buffer.byteLength(prefix) >= limit) {
        while (Buffer.byteLength(prefix) > limit) prefix = prefix.slice(0, -1);
        full = true;
      }
    };
    const special = /["\\\x00-\x1f]/g;
    while (this.peek()) {
      special.lastIndex = this.index;
      const match = special.exec(this.chunk);
      const end = match?.index ?? this.chunk.length;
      if (!full) append(this.chunk.slice(this.index, end));
      this.index = end;
      if (!match) continue;
      this.index++;
      if (match[0] === '"') return prefix;
      if (match[0] !== '\\') throw new SyntaxError('Control character in transcript string');
      const escape = this.peek();
      this.index++;
      let raw = '\\' + escape;
      if (escape === 'u') {
        for (let i = 0; i < 4; i++) {
          const hex = this.peek();
          if (!/[a-fA-F0-9]/.test(hex)) throw new SyntaxError('Invalid transcript escape');
          raw += hex;
          this.index++;
        }
      }
      append(JSON.parse('"' + raw + '"'));
    }
    throw new SyntaxError('Unterminated transcript string');
  }

  primitive() {
    const c = this.peek();
    for (const [literal, value] of [['true', true], ['false', false], ['null', null]]) {
      if (literal[0] !== c) continue;
      for (const char of literal) this.take(char);
      return value;
    }
    // Numeric fields are never hook discriminators. Consume any length number.
    if (c === '-') this.index++;
    const digits = () => {
      if (!/[0-9]/.test(this.peek())) throw new SyntaxError('Expected transcript digit');
      while (/[0-9]/.test(this.peek())) this.index++;
    };
    if (this.peek() === '0') this.index++;
    else digits();
    if (this.peek() === '.') {
      this.index++;
      digits();
    }
    if (/[eE]/.test(this.peek())) {
      this.index++;
      if (/[+-]/.test(this.peek())) this.index++;
      digits();
    }
    return 1;
  }

  // Check opaque subtrees without retaining their keys or values. One closing
  // delimiter per open container suffices, including across chunk boundaries.
  skipContainer() {
    const closers = [];
    let token = this.peek();
    for (;;) {
      if (token === '{' || token === '[') {
        if (closers.length === 4096) throw new SyntaxError('Transcript nesting limit exceeded');
        const closer = token === '{' ? '}' : ']';
        closers.push(closer);
        this.index++;
        this.whitespace();
        if (this.peek() !== closer) {
          if (closer === '}') this.skipMemberKey();
          token = this.peek();
          continue;
        }
        this.index++;
        closers.pop();
      } else if (token === '"') {
        this.string(0);
      } else {
        this.primitive();
      }

      // A complete value must be followed by its parent's end or another
      // member/element. After a comma, even an immediate closer is invalid.
      while (closers.length) {
        this.whitespace();
        const closer = closers.at(-1);
        if (this.peek() !== closer) {
          this.take(',');
          this.whitespace();
          if (closer === '}') this.skipMemberKey();
          break;
        }
        this.index++;
        closers.pop();
      }
      if (!closers.length) return;
      token = this.peek();
    }
  }

  skipMemberKey() {
    this.string(0);
    this.whitespace();
    this.take(':');
    this.whitespace();
  }

  value(shape) {
    this.whitespace();
    const c = this.peek();
    if (c === '"') return this.string(shape === 512 ? 512 : shape ? 256 : 0);
    if (c !== '[' && c !== '{') return this.primitive();
    if (c === '{' && shape && typeof shape === 'object') {
      this.index++;
      const object = Object.create(null);
      this.whitespace();
      if (this.peek() !== '}') {
        for (;;) {
          const key = this.string(256);
          this.whitespace();
          this.take(':');
          const selected = Object.hasOwn(shape, key);
          const value = this.value(selected ? shape[key] : null);
          if (selected) object[key] = value;
          this.whitespace();
          if (this.peek() !== ',') break;
          this.index++;
          this.whitespace();
        }
      }
      this.take('}');
      return object;
    }
    if (c === '[' && shape === ARRAY_RANGE) {
      const start = this.position();
      this.skipContainer();
      return { [ARRAY_RANGE]: true, start, end: this.position() };
    }
    this.skipContainer();
    return {};
  }
}

export function projectTranscriptObject(chunks, shape) {
  const cursor = new JsonCursor(chunks);
  const record = cursor.value(shape);
  cursor.whitespace();
  if (cursor.peek()) throw new SyntaxError('Trailing transcript data');
  return record;
}

export function* projectTranscriptItems(readChunks, range, shape) {
  if (!range?.[ARRAY_RANGE]) return;
  const cursor = new JsonCursor(readChunks(range.start, range.end));
  cursor.take('[');
  cursor.whitespace();
  if (cursor.peek() !== ']') {
    for (;;) {
      yield cursor.value(shape);
      cursor.whitespace();
      if (cursor.peek() !== ',') break;
      cursor.index++;
    }
  }
  cursor.take(']');
}
