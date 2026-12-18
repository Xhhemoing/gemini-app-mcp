import path from "node:path";
import {
  extractMarkdownH2Outline,
  saveGeneratedImages,
  saveReportToFile,
  stripInlineDataImageBase64,
  truncateMarkdown,
} from "./artifacts.js";
import { AUTO_CACHE_THRESHOLD_CHARS, isTerminalJobStatus } from "./job-helpers.js";
import type { InternalJobState, JobSnapshot, JobSummaryEntry } from "./job-manager.js";
import { renderFullReportMarkdown } from "./markdown.js";
import { compileTailFirstPrismReceipt } from "./receipt-compiler.js";
import type { ExtractedResponse } from "../types.js";

export function formatJobSnapshot(job: InternalJobState, maxCharsOverride?: number): JobSnapshot {
  const maxChars = maxCharsOverride ?? job.maxResponseChars;
  const durationFrozen =
    isTerminalJobStatus(job.status) || job.status === "timed_out" || job.status === "gated";
  const durationMs = Math.max(
    0,
    (durationFrozen ? job.updatedAt : Math.max(job.updatedAt, Date.now())) - job.startedAt,
  );
  let responseObj: JobSnapshot["response"];

  if (job.extracted || job.uiBanner || job.status === "timed_out" || (job.status !== "failed" && isTerminalJobStatus(job.status))) {
    const ext = job.extracted ?? {
      markdown: "",
      plainText: "",
      codeBlocks: [],
      sources: [],
      images: [],
    };
    const usePrismTailFirst = Boolean(job.savedFile && ext.markdown.length > maxChars);
    const prismCompiled = usePrismTailFirst
      ? compileTailFirstPrismReceipt(ext.markdown, {
          maxChars,
          savedFilePath: job.savedFile?.path,
        })
      : null;
    const truncated = prismCompiled
      ? { text: prismCompiled.text, truncated: prismCompiled.truncated, totalChars: prismCompiled.totalChars }
      : truncateMarkdown(ext.markdown, maxChars);
    const inlineImages =
      job.includeImagesInline && ext.images.length > 0
        ? ext.images
            .filter((img) => Boolean(img.base64))
            .map((img) => ({
              mimeType: img.mimeType || "image/png",
              base64: img.base64!,
            }))
        : undefined;

    const outline =
      job.savedFile && truncated.truncated ? extractMarkdownH2Outline(ext.markdown, 10) : [];
    responseObj = {
      markdown: truncated.text,
      truncated: truncated.truncated,
      totalChars: truncated.totalChars,
      ...(outline.length > 0 ? { outline } : {}),
      ...(prismCompiled
        ? {
            receipt: {
              utf8Bytes: prismCompiled.utf8Bytes,
              verdict: prismCompiled.verdict,
              refuteAlerts: prismCompiled.refuteAlerts,
              verbatimBlocks: prismCompiled.verbatimBlocks,
              findings: prismCompiled.findings,
              tableSlices: prismCompiled.tableSlices,
            },
          }
        : {}),
      ...(ext.thoughts ? { thoughts: ext.thoughts } : {}),
      codeBlocks: ext.codeBlocks,
      ...(job.includeSources && ext.sources.length > 0 ? { sources: ext.sources } : {}),
      ...(ext.canvas ? { canvas: ext.canvas } : {}),
      ...(job.savedFile ? { savedFile: job.savedFile } : {}),
      ...(job.savedFileError ? { savedFileError: job.savedFileError } : {}),
      ...(job.savedImages ? { savedImages: job.savedImages } : {}),
      ...(job.failedImages && job.failedImages.length > 0 ? { failedImages: job.failedImages } : {}),
      ...(inlineImages && inlineImages.length > 0 ? { inlineImages } : {}),
      ...(job.uiBanner ? { uiBanner: job.uiBanner } : {}),
      stoppedEarly: job.status === "stopped",
      timedOut: job.status === "timed_out",
      ...(job.partial ? { partial: true } : {}),
    };
  }

  const phase: JobSnapshot["phase"] =
    job.status === "running"
      ? job.dr.cloudDetached
        ? "cloud_researching"
        : job.feature === "deep_research" && !job.dr.planConfirmed
          ? "kickoff"
          : "generating"
      : job.status;
  const recommendedPollSec =
    job.status === "running"
      ? phase === "cloud_researching"
        ? 60
        : phase === "kickoff"
          ? 15
          : job.progressStage === "thinking" ||
              job.progressStage === "requesting" ||
              job.progressStage?.startsWith("cross_")
            ? 15
            : 5
      : 0;

  return {
    jobId: job.jobId,
    ...(job.recoveryHandle ? { recoveryHandle: job.recoveryHandle } : {}),
    status: job.status,
    phase,
    recommendedPollSec,
    transport: job.transport,
    ...(job.fallbackReason ? { fallbackReason: job.fallbackReason } : {}),
    ...(job.requestedModel ? { requestedModel: job.requestedModel } : {}),
    ...(job.modelDowngraded ? { modelDowngraded: true } : {}),
    feature: job.feature,
    isolation: job.isolation,
    temporaryActive: job.temporaryActive,
    ...(job.sessionKey ? { sessionKey: job.sessionKey } : {}),
    conversationId: job.session.conversationId,
    turnIndex: job.turnIndex,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    durationMs,
    ...(job.progressStage
      ? {
          progress: {
            stage: job.progressStage,
            ...(typeof job.progressTextChars === "number" ? { textChars: job.progressTextChars } : {}),
            ...(typeof job.progressThoughtChars === "number" ? { thoughtChars: job.progressThoughtChars } : {}),
            elapsedMs: durationMs,
          },
        }
      : {}),
    ...(job.suspiciousShortReply ? { suspiciousShortReply: true } : {}),
    ...(job.actionCardRequired ? { actionCardRequired: { ...job.actionCardRequired } } : {}),
    ...(job.crossReview
      ? {
          crossReview: {
            ...job.crossReview,
            r1: { ...job.crossReview.r1 },
            r2: { ...job.crossReview.r2 },
          },
        }
      : {}),
    session: job.session,
    ...(responseObj ? { response: responseObj } : {}),
    cleanup: job.cleanup,
    ...(job.error ? { error: job.error } : {}),
  };
}

export function toJobSummaryEntry(job: InternalJobState, now: number): JobSummaryEntry {
  const snap = formatJobSnapshot(job, 200);
  return {
    jobId: job.jobId,
    status: job.status,
    phase: snap.phase,
    ...(job.progressStage ? { stage: job.progressStage } : {}),
    transport: job.transport,
    model: job.session.currentModel ?? job.requestedModel ?? null,
    feature: job.feature,
    elapsedMs: snap.durationMs,
    updatedAgoMs: Math.max(0, now - job.updatedAt),
    ...(typeof job.progressTextChars === "number" ? { textChars: job.progressTextChars } : {}),
    ...(typeof job.progressThoughtChars === "number" ? { thoughtChars: job.progressThoughtChars } : {}),
    ...(job.saveToFile ? { saveToFile: job.saveToFile } : {}),
    ...(job.savedFile ? { savedFile: job.savedFile } : {}),
    conversationId: job.session.conversationId,
    ...(job.error ? { error: job.error } : {}),
  };
}

export async function materializeJobArtifacts(
  job: InternalJobState,
  extracted: ExtractedResponse,
  opts: { outputRoot?: string; autoCacheDir: string },
): Promise<void> {
  if (extracted.markdown && extracted.markdown.includes("data:image/")) {
    try {
      const imgDir = job.downloadImagesDir
        ? job.downloadImagesDir
        : job.saveToFile
          ? path.dirname(path.resolve(job.saveToFile))
          : opts.autoCacheDir;
      const stripped = await stripInlineDataImageBase64(extracted.markdown, imgDir, job.jobId, {
        outputRoot: opts.outputRoot,
      });
      extracted.markdown = stripped.markdown;
      if (stripped.savedImages.length > 0) {
        job.savedImages = [...(job.savedImages ?? []), ...stripped.savedImages];
      }
    } catch {
      // Non-fatal: keep original markdown if disk extraction fails
    }
  }

  const renderJobReport = () =>
    renderFullReportMarkdown({
      markdown: extracted.markdown,
      thoughts: extracted.thoughts,
      canvas: extracted.canvas,
      sources: job.includeSources ? extracted.sources : undefined,
      model: job.session.currentModel,
      conversationUrl: job.disposable ? undefined : job.session.url,
    });

  if (
    !job.saveToFile &&
    !job.explicitMaxResponseChars &&
    !job.skipAutoCache &&
    extracted.markdown.length > AUTO_CACHE_THRESHOLD_CHARS
  ) {
    try {
      const stamp = new Date().toISOString().slice(0, 10);
      const autoPath = path.join(opts.autoCacheDir, `${stamp}-${job.jobId}.md`);
      const saved = await saveReportToFile(autoPath, renderJobReport(), {
        outputRoot: opts.outputRoot,
        overwrite: true,
      });
      job.savedFile = { path: saved.savedPath, bytes: saved.bytes };
      job.maxResponseChars = Math.min(job.maxResponseChars, AUTO_CACHE_THRESHOLD_CHARS);
    } catch {
      // Non-fatal: fall back to normal inline truncation
    }
  }

  if (job.saveToFile) {
    try {
      const saved = await saveReportToFile(job.saveToFile, renderJobReport(), {
        outputRoot: opts.outputRoot,
        overwrite: job.overwriteSaveFile,
      });
      job.savedFile = { path: saved.savedPath, bytes: saved.bytes };
    } catch (err) {
      job.savedFileError = err instanceof Error ? err.message : String(err);
    }
  }

  if (job.downloadImagesDir && extracted.images.length > 0) {
    try {
      const imgResult = await saveGeneratedImages(
        extracted.images,
        job.downloadImagesDir,
        job.jobId,
        { outputRoot: opts.outputRoot },
      );
      job.savedImages = imgResult.saved;
      job.failedImages = imgResult.failed;
    } catch (err) {
      job.failedImages = [
        {
          url: job.downloadImagesDir,
          reason: err instanceof Error ? err.message : String(err),
        },
      ];
    }
  } else if (job.includeImagesInline && extracted.images.length > 0) {
    const failedInline = extracted.images
      .filter((img) => !img.base64)
      .map((img) => ({
        url: img.url,
        reason: img.extractionError || "missing_image_bytes",
      }));
    if (failedInline.length > 0) {
      job.failedImages = failedInline;
    }
  }
  if (!job.includeImagesInline) extracted.images = [];
}
