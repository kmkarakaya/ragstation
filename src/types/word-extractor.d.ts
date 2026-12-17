// word-extractor ships JavaScript and no declaration; this is the part of it RAGStation uses.
declare module "word-extractor" {
  class Document {
    getBody(): string;
  }
  export default class WordExtractor {
    extract(source: string | Buffer): Promise<Document>;
  }
}
