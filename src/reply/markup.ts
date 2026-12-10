import { canonical, fail, sha256 } from '../common/value.js';

export const DRAFT_BYTE_LIMIT = 256 * 1024;
const LINE_BYTE_LIMIT = 8192;
const TEXT_BYTE_LIMIT = 6144;
const LABEL_LIMIT = 64;
const MARKER_LIMIT = 170;
const CLAUSE_LIMIT = 256;
const REFERENCES_LIMIT = 12;

export interface Citation {
  source: string;
  edition: number;
  from: number;
  until: number;
  markerStart: number;
  markerEnd: number;
}

export interface Clause {
  ordinal: number;
  topic: string;
  text: string;
  start: number;
  end: number;
  citations: Citation[];
  digest: string;
}

interface ClauseInput {
  ordinal: number;
  topic: string;
  text: string;
  start: number;
  end: number;
  citations: Citation[];
}

export function clauseDigest(input: ClauseInput): string {
  return sha256(canonical(input));
}

type Mode = 'topic' | 'body' | 'escape' | 'marker';
export interface ParserProgress {
  state: Mode;
  bytes: number;
  clauses: number;
  lineStart: number;
}

function parseMarker(marker: string, markerStart: number, markerEnd: number): Citation {
  const parts = /^([a-z][a-z0-9_-]{0,63})@([1-9][0-9]{0,7}):(0|[1-9][0-9]{0,7})\.\.([1-9][0-9]{0,7})$/.exec(marker);
  if (!parts) fail('citation-syntax', 'bad source reference syntax', markerStart);
  const [, source, edition, from, until] = parts;
  if (Number(until) <= Number(from)) fail('citation-range', 'a reference range must be nonempty', markerStart);
  return {source: source!, edition: Number(edition), from: Number(from), until: Number(until), markerStart, markerEnd};
}

export class ReplyParser {
  private mode: Mode = 'topic';
  private byTopic = '';
  private visible = '';
  private visibleBytes = 0;
  private marker = '';
  private markerStart = 0;
  private refs: Citation[] = [];
  private byteOffset = 0;
  private lineStart = 0;
  private readonly completed: Clause[] = [];
  private ended = false;

  append(fragment: string): void {
    if (this.ended) fail('draft-ended', 'a sealed reply cannot receive fragments');
    for (const character of fragment) {
      const width = Buffer.byteLength(character);
      if (this.byteOffset + width > DRAFT_BYTE_LIMIT) fail('draft-size', 'the reply exceeds its byte budget', this.byteOffset);
      if (this.byteOffset + width - this.lineStart > LINE_BYTE_LIMIT) {
        fail('clause-size', 'the claim line exceeds its byte budget', this.lineStart);
      }
      if (character === '\r' || character === '\0' || (character.length === 1 && /[\ud800-\udfff]/.test(character))) {
        fail('clause-character', 'a claim contains an invalid scalar, CR or NUL', this.byteOffset);
      }
      switch (this.mode) {
        case 'topic': this.readTopic(character); break;
        case 'body': this.readBody(character); break;
        case 'escape': this.readEscape(character); break;
        case 'marker': this.readMarker(character, width); break;
      }
      this.byteOffset += width;
    }
  }

  progress(): ParserProgress {
    return {state: this.mode, bytes: this.byteOffset, clauses: this.completed.length, lineStart: this.lineStart};
  }

  finish(): Clause[] {
    if (this.ended) fail('draft-ended', 'the reply already ended');
    if (this.mode !== 'topic' || this.byTopic.length !== 0) {
      fail('incomplete-clause', 'a sealed reply must end at a complete claim line', this.lineStart);
    }
    if (this.completed.length === 0) fail('empty-draft', 'there are no complete claims');
    this.ended = true;
    return this.completed.map(clause => ({...clause, citations: clause.citations.map(ref => ({...ref}))}));
  }

  private readTopic(character: string): void {
    if (character === '|') {
      if (!this.byTopic) fail('clause-topic', 'topic label is empty', this.lineStart);
      this.mode = 'body';
      return;
    }
    const allowed = this.byTopic ? /[a-z0-9_-]/ : /[a-z]/;
    if (!allowed.test(character) || character.length !== 1 || this.byTopic.length >= LABEL_LIMIT) {
      fail('clause-topic', 'expected a lowercase topic label followed by a pipe', this.byteOffset);
    }
    this.byTopic += character;
  }

  private readBody(character: string): void {
    if (character === '\n') {
      this.completeLine();
    } else if (character === '\\') {
      this.mode = 'escape';
    } else if (character === '{') {
      this.mode = 'marker';
      this.markerStart = this.byteOffset;
      this.marker = '';
    } else if (character === '}') {
      fail('citation-syntax', 'unexpected closing brace outside a reference', this.byteOffset);
    } else {
      this.keep(character);
    }
  }

  private readEscape(character: string): void {
    if (character !== '\\' && character !== '{' && character !== '}') {
      fail('clause-escape', 'only a slash or brace can be escaped', this.byteOffset);
    }
    this.keep(character);
    this.mode = 'body';
  }

  private readMarker(character: string, width: number): void {
    if (character === '}') {
      if (this.refs.length >= REFERENCES_LIMIT) fail('citation-count', 'the claim has too many references', this.markerStart);
      this.refs.push(parseMarker(this.marker, this.markerStart, this.byteOffset + width));
      this.mode = 'body';
      return;
    }
    if (character.length !== 1 || !/[a-z0-9@:_\-.]/.test(character) || this.marker.length >= MARKER_LIMIT) {
      fail('citation-syntax', 'invalid or oversized source reference', this.byteOffset);
    }
    this.marker += character;
  }

  private keep(character: string): void {
    this.visibleBytes += Buffer.byteLength(character);
    if (this.visibleBytes > TEXT_BYTE_LIMIT) fail('clause-text', 'the claim text exceeds its byte limit', this.lineStart);
    this.visible += character;
  }

  private completeLine(): void {
    if (!this.visible.trim()) fail('clause-text', 'a claim needs visible text', this.lineStart);
    if (this.completed.length >= CLAUSE_LIMIT) fail('clause-count', 'the draft has too many claims', this.lineStart);
    const input: ClauseInput = {
      ordinal: this.completed.length + 1, topic: this.byTopic, text: this.visible,
      start: this.lineStart, end: this.byteOffset + 1, citations: this.refs,
    };
    this.completed.push({...input, digest: clauseDigest(input)});
    this.mode = 'topic';
    this.byTopic = '';
    this.visible = '';
    this.visibleBytes = 0;
    this.refs = [];
    this.lineStart = this.byteOffset + 1;
  }
}
