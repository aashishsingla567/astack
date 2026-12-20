import path from "node:path";
import { readJSON, writeJSON } from "automation-core/runtime";
import { array, literal, number, optional, parse, string, strictObject, type Infer } from "automation-core/schema";

export const markerSchema = strictObject({
  kind: literal("step-begin", "step-end", "press", "chapter", "title", "hold", "error"),
  id: optional(string),
  label: optional(string),
  tMs: number,
});
export type Marker = Infer<typeof markerSchema>;

const markersFileSchema = strictObject({ version: literal(1), markers: array(markerSchema) });

export function writeMarkers(dir: string, markers: Marker[]): Promise<void> {
  return writeJSON(path.join(dir, "markers.json"), { version: 1, markers });
}

export async function readMarkers(dir: string): Promise<Marker[]> {
  const raw = await readJSON(path.join(dir, "markers.json"));
  return parse(markersFileSchema, raw, "markers.json").markers;
}
