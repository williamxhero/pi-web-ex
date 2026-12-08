import type { ImageContent, ToolResultMessage } from "./types";

const mergedResults = new WeakMap<ToolResultMessage, WeakMap<ToolResultMessage["content"], ToolResultMessage>>();

function imageSource(image: ImageContent) {
  if (!("source" in image)) return image.data;
  return image.source.type === "url" ? image.source.url : image.source.data;
}

/** Add display-only progress to a failed call whose result omitted that output. */
export function withToolPartialOutput(result: ToolResultMessage, partial?: ToolResultMessage["content"]): ToolResultMessage {
  if (!result.isError || !partial?.length) return result;
  let byPartial = mergedResults.get(result);
  const cached = byPartial?.get(partial);
  if (cached) return cached;

  const finalText = result.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
  const finalImages = new Set(result.content.flatMap((block) => block.type === "image" ? [imageSource(block)] : []));
  const omitted = partial.filter((block) => block.type === "text"
    ? !finalText.includes(block.text.trim())
    : !finalImages.has(imageSource(block)));
  if (omitted.length === 0) return result;

  // Keep the final result's leading metadata (including Code mode's display header).
  const merged = { ...result, content: [...result.content, ...omitted] };
  if (!byPartial) {
    byPartial = new WeakMap();
    mergedResults.set(result, byPartial);
  }
  byPartial.set(partial, merged);
  return merged;
}
