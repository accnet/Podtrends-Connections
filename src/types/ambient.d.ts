declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string);
    readonly window: {
      readonly DOMParser: typeof DOMParser;
      readonly document: Document;
    };
  }
}
