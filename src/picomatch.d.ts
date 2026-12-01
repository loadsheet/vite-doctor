declare module "picomatch" {
  const picomatch: {
    (pattern: string, options: { dot: boolean }): (id: string) => boolean;
    scan(pattern: string): { isGlob: boolean };
  };
  export default picomatch;
}
