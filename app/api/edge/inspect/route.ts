import { NextResponse } from "next/server";
import { z } from "zod";

import { requireOrgSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { recordInspectionUsage } from "@/lib/usage";
import { effectiveTier, isTrialExpired, planFor } from "@/lib/plans";
import { FrameUnsuitableError, inspect, verdictFor } from "@/lib/inference/engine";
import { detectionsAsJson } from "@/lib/inference/postprocess";
import { ModelUnavailableError } from "@/lib/inference/model-source";
import { reasonMessage } from "@/lib/inference/frame-suitability";
import { PRODUCT_CATEGORIES } from "@/lib/inference/labels";
import { buildInspectionPayload, deliverWebhook } from "@/lib/webhooks";
import { storeInspectionImage } from "@/lib/storage";

export const runtime = "nodejs";
// Inference is CPU-bound; give it the longest window the platform allows.
export const maxDuration = 60;

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/**
 * Server-side inference for the dashboard's edge inspector, authenticated by
 * the operator's session cookie rather than an API key.
 *
 * This is the fallback for devices that cannot run the model in the browser —
 * iOS Safari in particular struggles to download and hold the ~37 MB model +
 * WASM runtime. In server mode the browser uploads a frame and gets back the
 * detections; the frame is inspected by the same model, just on the server.
 * It is slower (a network round trip per frame) and the frame leaves the
 * device, so the edge path stays the default; this exists so a phone can still
 * demo and inspect at all.
 */
const paramsSchema = z.object({
  line_id: z.string().trim().max(120).optional(),
  product_category: z.enum(PRODUCT_CATEGORIES).default("steel"),
  confidence: z.coerce.number().min(0.01).max(0.99).optional(),
});

export async function POST(request: Request) {
  const session = await requireOrgSession();
  if (!session) return NextResponse.json({ error: { code: "unauthorized", message: "Unauthorized" } }, { status: 401 });

  const organization = await prisma.organization.findUnique({
    where: { id: session.user.organizationId! },
    include: { subscription: true },
  });
  if (!organization) {
    return NextResponse.json({ error: { code: "no_org", message: "No organization" } }, { status: 404 });
  }
  if (isTrialExpired(organization)) {
    return NextResponse.json({ error: { code: "trial_expired", message: "Trial expired" } }, { status: 402 });
  }
  const tier = effectiveTier(organization);
  const limit = organization.subscription?.monthlyInspectionLimit ?? planFor(tier).monthlyInspectionLimit;
  const used = organization.subscription?.inspectionsUsedThisCycle ?? 0;
  if (tier === "TRIAL" && used >= limit) {
    return NextResponse.json({ error: { code: "quota_exceeded", message: "Quota exceeded" } }, { status: 429 });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: { code: "invalid_body", message: "Send multipart/form-data with an `image` field." } },
      { status: 400 },
    );
  }

  const file = form.get("image");
  if (!(file instanceof File) || file.size === 0) {
    return NextResponse.json(
      { error: { code: "missing_image", message: "The `image` field is required." } },
      { status: 400 },
    );
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return NextResponse.json(
      { error: { code: "image_too_large", message: `Images must be under ${MAX_IMAGE_BYTES / (1024 * 1024)}MB.` } },
      { status: 413 },
    );
  }

  const parsed = paramsSchema.safeParse({
    line_id: form.get("line_id") ?? undefined,
    product_category: form.get("product_category") ?? undefined,
    confidence: form.get("confidence") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: "invalid_parameters", message: parsed.error.issues.map((i) => i.message).join("; ") } },
      { status: 400 },
    );
  }
  const params = parsed.data;
  const buffer = Buffer.from(await file.arrayBuffer());

  let outcome;
  try {
    outcome = await inspect(buffer, {
      tier,
      category: params.product_category,
      filename: file.name || "frame.jpg",
      contentType: file.type || "image/jpeg",
      confidenceThreshold: params.confidence,
    });
  } catch (err) {
    if (err instanceof ModelUnavailableError) {
      return NextResponse.json({ error: { code: "model_unavailable", message: err.message } }, { status: 503 });
    }
    if (err instanceof FrameUnsuitableError) {
      // Same off-distribution guard the edge path applies — report it so the
      // client can show "not a steel surface" rather than inventing a verdict.
      return NextResponse.json(
        { error: { code: "frame_unsuitable", message: reasonMessage(err.verdict.reason), reason: err.verdict.reason } },
        { status: 422 },
      );
    }
    console.error("Edge server inference failed:", err);
    return NextResponse.json(
      { error: { code: "inference_failed", message: "The frame could not be processed." } },
      { status: 422 },
    );
  }

  const imageUrl = await storeInspectionImage(organization.id, buffer, file.type || "image/jpeg");
  const result = verdictFor(outcome.detections);

  const job = await prisma.inspectionJob.create({
    data: {
      organizationId: organization.id,
      imageUrl,
      productCategory: params.product_category,
      lineId: params.line_id ?? null,
      result,
      defects: detectionsAsJson(outcome.detections),
      modelVariant: outcome.modelVariant,
      inferenceSource: "server",
      processingTimeMs: outcome.processingTimeMs,
    },
  });

  await recordInspectionUsage(organization.id);

  if (organization.webhookUrl && organization.webhookSecret) {
    const payload = buildInspectionPayload({ ...job, defects: outcome.detections, result });
    void deliverWebhook(organization.webhookUrl, organization.webhookSecret, payload).catch(() => undefined);
  }

  return NextResponse.json(
    {
      inspection_id: job.id,
      result: result === "PASS" ? "pass" : "fail",
      defects: outcome.detections.map((d) => ({
        type: d.type,
        confidence: Number(d.confidence.toFixed(4)),
        bbox: d.bbox,
      })),
      model_variant: outcome.modelVariant,
      processing_time_ms: outcome.processingTimeMs,
      processed_at: job.createdAt.toISOString(),
    },
    { status: 200 },
  );
}
