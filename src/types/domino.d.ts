// @mixmark-io/domino ships a declaration for the module name "domino" and none for its own name; this is the part we
// use. The DOM is typed loosely because the project compiles without the DOM lib.
declare module "@mixmark-io/domino" {
  type DominoDocument = any;
  const domino: { createDocument(html?: string, force?: boolean): DominoDocument };
  export default domino;
}
