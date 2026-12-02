declare module "picomatch" {
  export default function picomatch(
    pattern: string | string[],
    options: { dot: boolean },
  ): (id: string) => boolean;
}
