import { subset, validRange } from "semver";
import {
  createRule,
  defineRulePack,
  type DoctorRule,
  type RuleContext,
} from "../../../core/index.js";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import { ownerRoot } from "../../design-system/rules/inventory.js";
import { diagnostics } from "../diagnostics.js";
import { isBundledImageSource } from "./bundled-image-source.js";
import { isUnoptimizedRemoteImage } from "./remote-image-source.js";

const nuxtImageTags = new Set([
  "NuxtImg",
  "nuxt-img",
  "nuxtImg",
  "Nuxt-Img",
  "nuxt-Img",
  "Nuxt-img",
  "NuxtPicture",
  "nuxt-picture",
  "nuxtPicture",
  "Nuxt-Picture",
  "nuxt-Picture",
  "Nuxt-picture",
]);
const nuxtImgTags = new Set(["NuxtImg", "nuxt-img", "nuxtImg", "Nuxt-Img", "nuxt-Img", "Nuxt-img"]);
const isNuxtImageTag = (name: string) => nuxtImageTags.has(name);
const isNuxtImgTag = (name: string) => nuxtImgTags.has(name);

export const preferNuxtImg = createRule({
  meta: {
    id: "nuxt-image/prefer-nuxtimg",
    title: "Use NuxtImg for app images",
    category: "images",
    severity: "info",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://image.nuxt.com/usage/nuxt-img#usage",
    requires: { template: true, nuxt: true },
  },
  create(ctx) {
    if (isNuxtOgImageTemplate(ctx)) return {};
    return {
      template: {
        element(node) {
          if (node.tag !== "img") return;
          const src = ctx.helpers.getStaticVueAttributeValue(node, "src");
          if (src && isBundledImageSource(ctx, src)) return;
          if (isUnoptimizedRemoteImage(ctx, node)) return;
          ctx.helpers.report(
            ctx,
            node,
            diagnostics.NUXT0006({
              why: "Raw <img> misses Nuxt Image optimization and responsive providers.",
              fix: "Use <NuxtImg> for application images.",
            }),
            {
              ruleId: "nuxt-image/prefer-nuxtimg",
              severity: "info",
              category: "images",
            },
          );
        },
      },
    };
  },
});

export const requireImageAlt = createRule({
  meta: {
    id: "nuxt-image/require-alt",
    title: "Provide alt text for Nuxt images",
    category: "images",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://image.nuxt.com/usage/nuxt-img#alt",
    requires: { template: true, nuxt: true },
  },
  create(ctx) {
    if (isNuxtOgImageTemplate(ctx)) return {};
    return {
      template: {
        element(node) {
          if (node.tag !== "img" && !isNuxtImageTag(node.tag)) return;
          if (
            ctx.helpers.hasVueAttribute(node, "alt") ||
            ctx.helpers.hasVueDirective(node, "bind", "alt")
          )
            return;
          ctx.helpers.report(
            ctx,
            node,
            diagnostics.NUXT0009({
              why: "Images need alt text or an explicit empty alt for decorative images.",
              fix: "Add alt text that describes the image.",
            }),
            {
              ruleId: "nuxt-image/require-alt",
              severity: "error",
              category: "images",
            },
          );
        },
      },
    };
  },
});

function isNuxtOgImageTemplate(ctx: RuleContext): boolean {
  const path = ctx.file.relativePath;
  if (
    !/(?:^|\/)components\/(?:OgImage|OgImageCommunity|og-image|OgImageTemplate)\/.+\.vue$/.test(
      path,
    ) ||
    path.endsWith(".browser.vue")
  )
    return false;

  const project = ctx.project;
  const root = ownerRoot(ctx);
  const owner = projectWorkspacePackages(project).find((item) => item.root === root);
  const nuxt =
    project.workspaceNuxt?.find((item) => item.root === root)?.nuxt ??
    ((project.runtimeGraphRoot ?? ".") === root ? project.nuxt : undefined);
  const ogImage = nuxt?.modules?.find((module) => module.name === "nuxt-og-image");
  const version = owner?.packages["nuxt-og-image"] ?? ogImage?.version;
  if (/\.(?:satori|takumi)\.vue$/.test(path)) {
    return Boolean(
      ogImage ||
      version ||
      owner?.packages["@nuxtjs/seo"] ||
      nuxt?.modules?.some((module) => module.name === "@nuxtjs/seo"),
    );
  }
  return Boolean(version && validRange(version) && subset(version, "^5.0.0"));
}

export const preferResponsiveDimensions = createRule({
  meta: {
    id: "nuxt-image/prefer-responsive-dimensions",
    title: "Provide image dimensions or sizes",
    category: "images",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://image.nuxt.com/usage/nuxt-img#width-height",
    requires: { template: true, nuxt: true },
  },
  create(ctx) {
    return {
      template: {
        element(node) {
          if (!isNuxtImageTag(node.tag)) return;
          const hasSizing = ["width", "height", "sizes"].some(
            (name) =>
              ctx.helpers.hasVueAttribute(node, name) ||
              ctx.helpers.hasVueDirective(node, "bind", name),
          );
          if (hasSizing) return;
          ctx.helpers.report(
            ctx,
            node,
            diagnostics.NUXT0008({
              why: "Nuxt images should declare dimensions or responsive sizes.",
              fix: "Add width/height for fixed images or sizes for responsive images.",
            }),
            {
              ruleId: "nuxt-image/prefer-responsive-dimensions",
              severity: "warn",
              category: "images",
            },
          );
        },
      },
    };
  },
});

export const preferNuxtPictureForFormats = createRule({
  meta: {
    id: "nuxt-image/prefer-nuxtpicture-for-formats",
    title: "Use NuxtPicture for format negotiation",
    category: "images",
    severity: "info",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://image.nuxt.com/usage/nuxt-picture#format",
    requires: { template: true, nuxt: true },
  },
  create(ctx) {
    return {
      template: {
        element(node) {
          if (!isNuxtImgTag(node.tag)) return;
          const format = ctx.helpers.getStaticVueAttributeValue(node, "format");
          if (!format || !/(webp|avif)/i.test(format) || isUnoptimizedRemoteImage(ctx, node))
            return;
          ctx.helpers.report(
            ctx,
            node,
            diagnostics.NUXT0007({
              why: "Format negotiation is clearer with <NuxtPicture>.",
              fix: "Use <NuxtPicture> when serving modern formats with fallbacks.",
            }),
            {
              ruleId: "nuxt-image/prefer-nuxtpicture-for-formats",
              severity: "info",
              category: "images",
            },
          );
        },
      },
    };
  },
});

export const rules: DoctorRule[] = [
  preferNuxtImg,
  requireImageAlt,
  preferResponsiveDimensions,
  preferNuxtPictureForFormats,
];

export const nuxtImageRulePack = defineRulePack({
  name: "vite-doctor/nuxt-image",
  version: "0.0.0",
  activation: { nuxt: ">=4", packages: ["@nuxt/image"], modules: ["@nuxt/image"] },
  rules,
  presets: { recommended: rules.map((rule) => rule.meta.id) },
});

export default nuxtImageRulePack;
