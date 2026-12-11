/* =====================================================================
   app.js — ExactSize Zero-Blur File Compressor UI & Workflow
   =====================================================================
   Cleanly structured into:
   1. Limits, State & Format Helpers
   2. Progress Bar & Live Duration Timer
   3. PDF / Image Session Helpers
   4. File Upload & Validation
   5. Compression Handlers (PDF, DOCX, Image, Merge)
   6. Queue, Summary & Side-by-Side Clarity Inspector
   7. Event Listeners
   ===================================================================== */

(() => {
  /* -------------------------------------------------------------------
     1. Limits, State & Format Helpers
     ------------------------------------------------------------------- */
  const MAX_DOC_MB = 500;
  const MAX_IMG_KB = 10240; // 10 MB
  const MAX_BATCH_FILES = 20;
  const MAX_DOC_BYTES = MAX_DOC_MB * 1024 * 1024;
  const MAX_IMG_BYTES = MAX_IMG_KB * 1024;
  const MIN_TARGET_BYTES = 2 * 1024;
  const MIN_REDUCTION_PCT = 5;
  const MAX_REDUCTION_PCT = 50;

  const $ = (sel) => document.querySelector(sel);
  const yieldToMain = () => new Promise((resolve) => setTimeout(resolve, 0));

  const state = {
    items: [],
    selectedId: null,
    activePage: 1,
    defaultTarget: {
      mode: "pct", // "pct" | "size"
      reductionPct: 50,
      targetVal: "2",
      targetUnit: "MB"
    },
    jobToken: 0,
    nextId: 1,
    lastRunTargetId: null,
    pendingSafeOverrides: new Map(),
    isLoading: false,
    timerStart: 0,
    lastPercent: 0,
    estimatedTotalSec: 0,
    timerInterval: null
  };

  const getItemOrigSize = (item) => item.origSize ?? item.file.size;

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "—";
    if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(2)} MB`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "0.0s";
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const mins = Math.floor(sec / 60);
    const remSec = Math.round(sec % 60);
    return `${mins}m ${remSec}s`;
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"]/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;"
    }[ch]));
  }

  function showLimitAlert(messages) {
    if (!messages.length) {
      $("#limitAlert").hidden = true;
      return;
    }
    $("#limitAlertText").textContent = messages.join(" | ");
    $("#limitAlert").hidden = false;
  }

  function getFileKind(file) {
    const name = file.name.toLowerCase();
    if (file.type === "application/pdf" || name.endsWith(".pdf")) return "pdf";
    if (
      file.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
      name.endsWith(".docx")
    ) {
      return "docx";
    }
    if (/^image\/(jpeg|png|webp)$/i.test(file.type) || /\.(jpe?g|png|webp)$/i.test(name)) {
      return "img";
    }
    return null;
  }

  function cloneTargetConfig(cfg) {
    return {
      mode: cfg.mode === "size" ? "size" : "pct",
      reductionPct: Math.min(MAX_REDUCTION_PCT, Math.max(MIN_REDUCTION_PCT, Math.round(Number(cfg.reductionPct) || 50))),
      targetVal: String(cfg.targetVal || "2"),
      targetUnit: cfg.targetUnit === "KB" ? "KB" : "MB"
    };
  }

  function getSelectedItem() {
    return state.items.find((it) => it.id === state.selectedId) || state.items[0] || null;
  }

  function getActiveTargetConfig() {
    const selected = getSelectedItem();
    return (selected && selected.targetConfig) || state.defaultTarget;
  }

  function getTargetBytesForConfig(cfg, origSizeBytes) {
    if (!cfg || cfg.mode === "pct") {
      const pct = Math.min(MAX_REDUCTION_PCT, Math.max(MIN_REDUCTION_PCT, (cfg && cfg.reductionPct) || 50));
      const keepRatio = (100 - pct) / 100;
      return Math.max(MIN_TARGET_BYTES, Math.round(origSizeBytes * keepRatio));
    }
    const raw = parseFloat(cfg.targetVal);
    const unit = cfg.targetUnit || "MB";
    if (!Number.isFinite(raw) || raw <= 0) return Math.max(MIN_TARGET_BYTES, 1024 * 1024);
    const bytes = unit === "MB" ? raw * 1024 * 1024 : raw * 1024;
    return Math.max(MIN_TARGET_BYTES, Math.round(bytes));
  }

  function getTargetBytesForItem(item) {
    return getTargetBytesForConfig((item && item.targetConfig) || state.defaultTarget, getItemOrigSize(item));
  }

  function getTargetLabelForConfig(cfg) {
    if (!cfg || cfg.mode === "pct") {
      const pct = Math.min(MAX_REDUCTION_PCT, Math.max(MIN_REDUCTION_PCT, (cfg && cfg.reductionPct) || 50));
      return `${pct}% Off`;
    }
    const raw = parseFloat(cfg.targetVal);
    const unit = cfg.targetUnit || "MB";
    const val = Number.isFinite(raw) && raw > 0 ? raw : 1;
    return `${val} ${unit}`;
  }

  function syncControlsFromTargetConfig(cfg) {
    const safeCfg = cloneTargetConfig(cfg || state.defaultTarget);
    const isPct = safeCfg.mode === "pct";
    $("#tabPct").classList.toggle("active", isPct);
    $("#tabPct").setAttribute("aria-selected", String(isPct));
    $("#tabSize").classList.toggle("active", !isPct);
    $("#tabSize").setAttribute("aria-selected", String(!isPct));
    $("#pctModePanel").hidden = !isPct;
    $("#sizeModePanel").hidden = isPct;

    $("#pctRange").value = String(safeCfg.reductionPct);
    $("#pctInput").value = String(safeCfg.reductionPct);
    document.querySelectorAll("#pctModePanel .chip").forEach((c) => {
      c.classList.toggle("active-chip", Number(c.dataset.pct) === safeCfg.reductionPct);
    });

    $("#targetVal").value = safeCfg.targetVal;
    $("#targetUnit").value = safeCfg.targetUnit;
  }

  function estimateBatchSeconds(items) {
    let totalSec = 0;
    for (const it of items) {
      const mb = getItemOrigSize(it) / 1048576;
      if (it.kind === "img") {
        totalSec += 0.25 + mb * 0.12;
      } else {
        totalSec += 0.45 + mb * 0.14;
      }
    }
    return Math.max(0.5, totalSec);
  }

  /* -------------------------------------------------------------------
     2. Progress Bar & Live Duration Timer
     ------------------------------------------------------------------- */

  function refreshLiveClock() {
    if (!state.timerStart) return;
    const elapsedSec = (performance.now() - state.timerStart) / 1000;
    $("#elapsedTimeText").textContent = `Elapsed: ${formatDuration(elapsedSec)}`;

    if (state.lastPercent >= 100) {
      $("#etaTimeText").textContent = "Remaining: 0.0s (Done)";
      return;
    }

    let remainingSec;
    if (state.lastPercent >= 15 && elapsedSec > 0.4) {
      const projectedTotal = elapsedSec / (state.lastPercent / 100);
      remainingSec = Math.max(0.2, projectedTotal - elapsedSec);
    } else {
      remainingSec = Math.max(0.3, state.estimatedTotalSec - elapsedSec);
    }
    $("#etaTimeText").textContent = `Remaining: ~${formatDuration(remainingSec)}`;
  }

  function startLiveTimer(estimatedSec) {
    stopLiveTimer();
    state.timerStart = performance.now();
    state.lastPercent = 0;
    state.estimatedTotalSec = estimatedSec;
    refreshLiveClock();
    state.timerInterval = setInterval(refreshLiveClock, 200);
  }

  function stopLiveTimer() {
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
  }

  function updateProgress(percent, label) {
    const box = $("#loadingBox");
    if (percent === null) {
      stopLiveTimer();
      box.hidden = true;
      return;
    }
    const done = Math.min(100, Math.max(0, Math.round(percent)));
    state.lastPercent = done;
    box.hidden = false;
    $("#loadingStep").textContent = label || "Working…";
    $("#loadingPct").textContent = `${done}% Done · ${100 - done}% Left`;
    $("#loadingFill").style.width = `${done}%`;
    refreshLiveClock();
  }

  /* -------------------------------------------------------------------
     3. PDF / Image Session Helpers
     ------------------------------------------------------------------- */

  async function loadPdfJsDocument(arrayBuffer) {
    if (!window.pdfjsLib) {
      throw new Error("PDF.js library did not load. Please check your internet connection and reload.");
    }
    const data = new Uint8Array(arrayBuffer.slice(0));
    try {
      return await pdfjsLib.getDocument({ data }).promise;
    } catch (_) {
      return await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)), disableWorker: true }).promise;
    }
  }

  async function openPdfSession(arrayBuffer) {
    const doc = await loadPdfJsDocument(arrayBuffer);
    return { doc, pageCount: doc.numPages, cache: new Map() };
  }

  async function loadImageSource(file) {
    if (typeof createImageBitmap === "function") {
      try {
        return await createImageBitmap(file);
      } catch (_) {
        // Fallback to HTMLImageElement below
      }
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  async function getRenderedPageDataUrl(session, pageNum) {
    if (!session || !session.doc) return "";
    if (session.cache.has(pageNum)) return session.cache.get(pageNum);

    const page = await session.doc.getPage(pageNum);
    const vp = page.getViewport({ scale: 1.7 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    const dataUrl = canvas.toDataURL("image/jpeg", 0.9);
    if (session.cache.size >= 16) {
      const oldestKey = session.cache.keys().next().value;
      session.cache.delete(oldestKey);
    }
    session.cache.set(pageNum, dataUrl);
    return dataUrl;
  }

  async function renderAllPdfPagesHighDpi(arrayBuffer, fileName) {
    const doc = await loadPdfJsDocument(arrayBuffer);
    const pageCount = doc.numPages;
    const renderScale = pageCount > 150 ? 1.35 : pageCount > 60 ? 1.6 : 1.85;
    const canvases = [];
    const pageSizes = [];

    for (let p = 1; p <= pageCount; p++) {
      if (p === 1 || p % 3 === 0 || p === pageCount) {
        const pct = 45 + Math.round((p / pageCount) * 28);
        updateProgress(pct, `Rendering pages for ${fileName} (${p}/${pageCount})`);
        await yieldToMain();
      }
      const page = await doc.getPage(p);
      const vpBase = page.getViewport({ scale: 1 });
      const vpSharp = page.getViewport({ scale: renderScale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(vpSharp.width));
      canvas.height = Math.max(1, Math.round(vpSharp.height));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vpSharp }).promise;

      canvases.push(canvas);
      pageSizes.push([vpBase.width.toFixed(2), vpBase.height.toFixed(2)]);
    }
    return { canvases, pageSizes };
  }

  /* -------------------------------------------------------------------
     4. Step 1: File Upload & Validation
     ------------------------------------------------------------------- */

  async function handleFiles(fileList) {
    const incoming = [...fileList];
    if (!incoming.length) return;

    const errors = [];
    let addedCount = 0;
    let firstAddedId = null;

    $("#limitAlert").hidden = true;
    state.isLoading = true;
    renderAll();
    startLiveTimer(1.0);

    try {
      for (const file of incoming) {
        if (state.items.length >= MAX_BATCH_FILES) {
          errors.push(`Batch limit reached: Maximum ${MAX_BATCH_FILES} files allowed in queue.`);
          break;
        }

        const kind = getFileKind(file);
        if (!kind) {
          errors.push(`"${file.name}" is unsupported. Allowed: PDF, DOCX, JPG, PNG, WebP.`);
          continue;
        }
        if (kind === "img" && file.size > MAX_IMG_BYTES) {
          errors.push(
            `Image "${file.name}" (${formatBytes(file.size)}) exceeds the ${MAX_IMG_KB.toLocaleString()} KB (${MAX_IMG_KB / 1024} MB) upload limit.`
          );
          continue;
        }
        if ((kind === "pdf" || kind === "docx") && file.size > MAX_DOC_BYTES) {
          errors.push(
            `Document "${file.name}" (${formatBytes(file.size)}) exceeds the ${MAX_DOC_MB} MB upload limit.`
          );
          continue;
        }

        try {
          let newItem;
          if (kind === "pdf") {
            updateProgress(35, `Loading PDF ${file.name}…`);
            const arrayBuffer = await file.arrayBuffer();
            const origPdf = await openPdfSession(arrayBuffer);
            newItem = {
              id: state.nextId++,
              kind: "pdf",
              sourceLabel: "PDF",
              file,
              origSize: file.size,
              rawBuffer: arrayBuffer,
              pdfBuffer: arrayBuffer,
              fullOrigPdf: origPdf,
              origPdf,
              srcs: null,
              pageSizes: null,
              pageCount: origPdf.pageCount,
              origUrl: "",
              status: "ready",
              result: null
            };
          } else if (kind === "docx") {
            updateProgress(45, `Loading Word document ${file.name}…`);
            const arrayBuffer = await file.arrayBuffer();
            newItem = {
              id: state.nextId++,
              kind: "docx",
              sourceLabel: "DOCX",
              file,
              origSize: file.size,
              rawBuffer: arrayBuffer,
              pdfBuffer: null,
              fullOrigPdf: null,
              origPdf: null,
              srcs: null,
              pageSizes: null,
              pageCount: 1,
              origUrl: "",
              status: "ready",
              result: null
            };
          } else {
            updateProgress(45, `Loading image ${file.name}…`);
            const imgSrc = await loadImageSource(file);
            newItem = {
              id: state.nextId++,
              kind: "img",
              sourceLabel: "IMG",
              file,
              origSize: file.size,
              rawBuffer: null,
              pdfBuffer: null,
              fullOrigPdf: null,
              origPdf: null,
              srcs: [imgSrc],
              pageSizes: null,
              pageCount: 1,
              origUrl: URL.createObjectURL(file),
              status: "ready",
              result: null
            };
          }

          state.items.push({
            ...newItem,
            targetConfig: cloneTargetConfig(state.defaultTarget)
          });
          addedCount++;
          if (firstAddedId === null) firstAddedId = newItem.id;
        } catch (err) {
          console.error(err);
          errors.push(
            `Could not read "${file.name}": ${err && err.message ? err.message : "File may be encrypted or corrupted."}`
          );
        }
      }
    } finally {
      state.isLoading = false;
      updateProgress(null);
      $("#compromiseCard").hidden = true;
    }

    if (errors.length) {
      showLimitAlert(errors);
      $("#statusMsg").textContent = errors[0];
    } else if (addedCount > 0) {
      const est = formatDuration(estimateBatchSeconds(state.items));
      $("#statusMsg").textContent =
        `${addedCount} file(s) uploaded · Select your reduction % in Step 2 and click Compress (~${est}).`;
    }

    if (firstAddedId !== null) {
      state.selectedId = firstAddedId;
      state.activePage = 1;
    } else if (!state.items.some((it) => it.id === state.selectedId) && state.items.length) {
      state.selectedId = state.items[0].id;
      state.activePage = 1;
    }

    syncControlsFromTargetConfig(getActiveTargetConfig());
    renderAll();
  }

  /* -------------------------------------------------------------------
     5. Step 3: Compression Handlers (PDF, DOCX, Image, Merge)
     ------------------------------------------------------------------- */

  function showBlurWarning(item, origSize, targetBytes, safeBlob, safeMethod, reason, onUseSafe) {
    updateProgress(null);
    if (item && item.id) state.lastRunTargetId = item.id;
    item.status = "ready";
    renderAll();

    const reqPct = ((1 - targetBytes / Math.max(1, origSize)) * 100).toFixed(1);
    const safePct = ((1 - safeBlob.size / Math.max(1, origSize)) * 100).toFixed(1);

    $("#compromiseText").innerHTML =
      `You requested reducing <strong>${escapeHtml(item.file.name)}</strong> from ` +
      `<strong>${formatBytes(origSize)}</strong> to <strong>${formatBytes(targetBytes)}</strong> ` +
      `(<strong>${reqPct}% reduction</strong>).<br><br>` +
      `<strong>Why Warning Appeared:</strong> ${escapeHtml(reason)}<br>` +
      `If we force your exact requirement, pages/images <strong>will lose sharpness or become blurry</strong>.<br><br>` +
      `Safe Zero-Blur Minimum for this file: <strong>${formatBytes(safeBlob.size)}</strong> (<strong>${safePct}% reduction</strong>, 100% sharp).`;

    $("#compromiseCard").hidden = false;
    $("#compromiseCard").scrollIntoView({ behavior: "smooth", block: "center" });
    $("#useSafeSizeBtn").onclick = () => onUseSafe(safeBlob, safeMethod);
  }

  async function handleMergeImagesFlow(imageItems, itemsToProcess, forceAllowBlur, activeTargetLabel, autoDownload, token) {
    const totalImgOrigBytes = imageItems.reduce((sum, it) => sum + getItemOrigSize(it), 0);
    const targetBytes = getTargetBytesForConfig(getActiveTargetConfig(), totalImgOrigBytes);
    const mergeStart = performance.now();
    const bitmaps = imageItems.map((it) => it.srcs[0]);

    const merged = await SizeLockEngine.mergeImagesToPdfBlob(
      bitmaps,
      targetBytes,
      totalImgOrigBytes,
      forceAllowBlur,
      (doneImg, totalImg, passNum) => {
        const pct = Math.round((doneImg / totalImg) * 85);
        updateProgress(pct, `Merging image ${doneImg}/${totalImg} into PDF (Pass ${passNum})…`);
      }
    );

    const buildMergedItem = async (blob, method, fits, usedTarget) => {
      const optBuf = await blob.arrayBuffer();
      const optPdf = await openPdfSession(optBuf);
      return {
        id: state.nextId++,
        kind: "pdf",
        sourceLabel: `MERGED (${imageItems.length} IMGs)`,
        file: new File([blob], "merged-images.pdf", { type: "application/pdf" }),
        origSize: totalImgOrigBytes,
        rawBuffer: optBuf,
        pdfBuffer: optBuf,
        fullOrigPdf: optPdf,
        origPdf: optPdf,
        srcs: null,
        pageSizes: null,
        pageCount: optPdf.pageCount,
        origUrl: imageItems[0].origUrl,
        status: fits ? "ok" : "warn",
        result: {
          blob,
          optPdf,
          previewUrl: "",
          method,
          durationSec: (performance.now() - mergeStart) / 1000,
          fits,
          targetBytes: usedTarget,
          targetLabel: activeTargetLabel,
          outName: "merged-images-compressed.pdf"
        }
      };
    };

    const mergedIds = new Set(imageItems.map((it) => it.id));

    if (merged.blurRisk && !forceAllowBlur) {
      const dummyItem = { file: { name: `${imageItems.length} Merged Images.pdf` }, status: "ready" };
      showBlurWarning(
        dummyItem,
        totalImgOrigBytes,
        targetBytes,
        merged.safeBlob,
        `Merged ${imageItems.length} IMGs → Zero-Blur PDF`,
        "Merging these images under your strict target requires shrinking pixel dimensions below full resolution.",
        async (safeBlob) => {
          const mergedItem = await buildMergedItem(safeBlob, `Merged ${imageItems.length} IMGs · Zero-Blur Safe`, true, safeBlob.size);
          const remainingItems = state.items.filter((it) => !mergedIds.has(it.id));
          const remainingToRun = itemsToProcess.filter((it) => !mergedIds.has(it.id));
          state.items = [mergedItem, ...remainingItems];
          state.selectedId = mergedItem.id;
          $("#compromiseCard").hidden = true;
          renderAll();
          if (remainingToRun.length) startCompressionFlow(false);
          else if (autoDownload) triggerDownload(mergedItem.result.blob, mergedItem.result.outName);
        }
      );
      return { pausedForWarning: true, remainingToRun: [] };
    }

    const mergedItem = await buildMergedItem(
      merged.blob,
      `Merged ${imageItems.length} IMGs → PDF (${Math.round(merged.quality * 100)}% Q)`,
      merged.fits,
      targetBytes
    );
    const remainingItems = state.items.filter((it) => !mergedIds.has(it.id));
    const remainingToRun = itemsToProcess.filter((it) => !mergedIds.has(it.id));

    state.items = [mergedItem, ...remainingItems];
    state.selectedId = mergedItem.id;
    state.activePage = 1;
    renderAll();

    if (!remainingToRun.length) {
      const elapsed = mergedItem.result.durationSec;
      updateProgress(100, `Merged & compressed in ${formatDuration(elapsed)}!`);
      $("#statusMsg").textContent = `Merged ${imageItems.length} images into 1 PDF in ${formatDuration(elapsed)}.`;
      if (autoDownload) triggerDownload(mergedItem.result.blob, mergedItem.result.outName);
      setTimeout(() => {
        if (token === state.jobToken) updateProgress(null);
      }, 2000);
    }

    return { pausedForWarning: false, remainingToRun };
  }

  async function compressPdfItem(item, origSize, targetBytes, forceAllowBlur, pageRangeStr, activeTargetLabel) {
    const itemStart = performance.now();
    const baseName = item.file.name.replace(/\.[^.]+$/, "");
    let workingBuffer = item.pdfBuffer;
    let rangeBadge = "";

    if (!workingBuffer) {
      updateProgress(20, `Converting ${item.file.name} to PDF…`);
      workingBuffer = await SizeLockEngine.convertDocxToPdfBuffer(item.rawBuffer);
      item.pdfBuffer = workingBuffer;
      item.origPdf = await openPdfSession(workingBuffer);
      item.fullOrigPdf = item.origPdf;
      item.pageCount = item.origPdf.pageCount;
    }

    if (item.kind === "pdf" && pageRangeStr) {
      const trimmed = await SizeLockEngine.extractPdfPageRange(workingBuffer, pageRangeStr);
      if (trimmed) {
        workingBuffer = trimmed.buffer;
        rangeBadge = `Pages ${pageRangeStr} · `;
        item.origPdf = await openPdfSession(workingBuffer);
        item.pageCount = trimmed.keptCount;
        item.srcs = null;
      }
    } else if (item.fullOrigPdf && item.origPdf !== item.fullOrigPdf) {
      item.origPdf = item.fullOrigPdf;
      item.pageCount = item.fullOrigPdf.pageCount;
      item.srcs = null;
    }

    updateProgress(25, `${item.file.name}: Zero-Blur Calibration…`);
    await yieldToMain();

    const smart = await SizeLockEngine.optimizePdfExact(
      workingBuffer,
      targetBytes,
      forceAllowBlur,
      (done, total, stageLabel) => {
        const pct = 25 + Math.round((done / Math.max(1, total)) * 55);
        updateProgress(pct, `${item.file.name}: ${stageLabel} (${done}/${total})`);
      }
    );

    const safeBlob =
      smart && smart.blob && smart.blob.size < workingBuffer.byteLength
        ? smart.blob
        : new Blob([workingBuffer], { type: "application/pdf" });
    const safeMethod = smart && smart.method ? `${rangeBadge}${smart.method}` : `${rangeBadge}Vector Sharp`;

    if (smart && smart.blurRisk && !forceAllowBlur) {
      showBlurWarning(
        item,
        origSize,
        targetBytes,
        safeBlob,
        `${safeMethod} (Zero-Blur Safe)`,
        smart.reason,
        (chosenBlob, chosenMethod) => {
          state.pendingSafeOverrides.set(item.id, {
            blob: chosenBlob,
            method: chosenMethod,
            outName: `${baseName}-compressed.pdf`
          });
          startCompressionFlow(false, item.id);
        }
      );
      return { paused: true };
    }

    let finalBlob = safeBlob;
    let finalMethod = safeMethod;

    // Tier 3 raster solver runs only if user confirmed Force Anyway and vector pass wasn't enough
    if (forceAllowBlur && smart && smart.needsRaster && finalBlob.size > targetBytes) {
      if (!item.srcs) {
        const rendered = await renderAllPdfPagesHighDpi(workingBuffer, item.file.name);
        item.srcs = rendered.canvases;
        item.pageSizes = rendered.pageSizes;
      }
      const deep = await SizeLockEngine.deepVisualPdfCompress(
        item.srcs,
        item.pageSizes,
        targetBytes,
        origSize,
        (donePg, totalPg, passNum) => {
          const pct = 75 + Math.round((donePg / totalPg) * 20);
          updateProgress(pct, `Forced Visual Pass ${passNum}: Page ${donePg}/${totalPg}`);
        }
      );
      if (deep.blob && deep.blob.size < finalBlob.size) {
        finalBlob = deep.blob;
        finalMethod = `${rangeBadge}Forced Visual (${Math.round(deep.quality * 100)}% Q)`;
      }
    }

    const optBuf = await finalBlob.arrayBuffer();
    const optPdf = await openPdfSession(optBuf);

    return {
      paused: false,
      result: {
        blob: finalBlob,
        optPdf,
        previewUrl: "",
        method: finalMethod,
        durationSec: (performance.now() - itemStart) / 1000,
        fits: finalBlob.size <= targetBytes * 1.02,
        targetBytes,
        targetLabel: activeTargetLabel,
        outName: `${baseName}-compressed.pdf`
      }
    };
  }

  async function compressDocxItem(item, origSize, targetBytes, forceAllowBlur, activeTargetLabel) {
    const itemStart = performance.now();
    const baseName = item.file.name.replace(/\.[^.]+$/, "");

    updateProgress(40, `Compressing Word file ${item.file.name}…`);
    const docxRes = await SizeLockEngine.optimizeDocxExact(
      item.rawBuffer,
      targetBytes,
      forceAllowBlur,
      (done, total) => {
        const pct = 40 + Math.round((done / Math.max(1, total)) * 45);
        updateProgress(pct, `Optimizing Word media ${done}/${total}`);
      }
    );

    if (docxRes.blurRisk && !forceAllowBlur) {
      showBlurWarning(
        item,
        origSize,
        targetBytes,
        docxRes.safeBlob,
        "DOCX Zero-Blur Safe",
        docxRes.reason,
        (chosenBlob, chosenMethod) => {
          state.pendingSafeOverrides.set(item.id, {
            blob: chosenBlob,
            method: chosenMethod,
            outName: `${baseName}-compressed.docx`
          });
          startCompressionFlow(false, item.id);
        }
      );
      return { paused: true };
    }

    return {
      paused: false,
      result: {
        blob: docxRes.blob,
        optPdf: null,
        previewUrl: "",
        method: docxRes.method,
        durationSec: (performance.now() - itemStart) / 1000,
        fits: docxRes.fits,
        targetBytes,
        targetLabel: activeTargetLabel,
        outName: `${baseName}-compressed.docx`
      }
    };
  }

  async function compressImageItem(item, origSize, targetBytes, forceAllowBlur, convertImgToPdf, activeTargetLabel) {
    const itemStart = performance.now();
    const baseName = item.file.name.replace(/\.[^.]+$/, "");

    updateProgress(55, `Calibrating ${item.file.name} at 100% resolution…`);
    await yieldToMain();

    if (convertImgToPdf) {
      const pdfConv = await SizeLockEngine.mergeImagesToPdfBlob([item.srcs[0]], targetBytes, origSize, forceAllowBlur);
      if (pdfConv.blurRisk && !forceAllowBlur) {
        showBlurWarning(
          item,
          origSize,
          targetBytes,
          pdfConv.safeBlob,
          "IMG → PDF Zero-Blur Safe",
          "Keeping 100% full image sharpness inside PDF cannot shrink to this target size.",
          (chosenBlob, chosenMethod) => {
            state.pendingSafeOverrides.set(item.id, {
              blob: chosenBlob,
              method: chosenMethod,
              outName: `${baseName}-compressed.pdf`
            });
            startCompressionFlow(false, item.id);
          }
        );
        return { paused: true };
      }

      const optBuf = await pdfConv.blob.arrayBuffer();
      const optPdf = await openPdfSession(optBuf);
      return {
        paused: false,
        result: {
          blob: pdfConv.blob,
          optPdf,
          previewUrl: "",
          method: `IMG → PDF (${Math.round(pdfConv.quality * 100)}% Q)`,
          durationSec: (performance.now() - itemStart) / 1000,
          fits: pdfConv.fits,
          targetBytes,
          targetLabel: activeTargetLabel,
          outName: `${baseName}-compressed.pdf`
        }
      };
    }

    const imgRes = await SizeLockEngine.optimizeImageExact(item.srcs[0], item.file, targetBytes, forceAllowBlur);
    if (imgRes.blurRisk && !forceAllowBlur) {
      showBlurWarning(
        item,
        origSize,
        targetBytes,
        imgRes.safeBlob,
        `Zero-Blur Safe (${Math.round(imgRes.quality * 100)}% Q)`,
        imgRes.reason,
        (chosenBlob, chosenMethod) => {
          state.pendingSafeOverrides.set(item.id, {
            blob: chosenBlob,
            method: chosenMethod,
            outName: `${baseName}-compressed.${imgRes.outExt}`
          });
          startCompressionFlow(false, item.id);
        }
      );
      return { paused: true };
    }

    return {
      paused: false,
      result: {
        blob: imgRes.blob,
        optPdf: null,
        previewUrl: URL.createObjectURL(imgRes.blob),
        method: imgRes.method,
        durationSec: (performance.now() - itemStart) / 1000,
        fits: imgRes.fits,
        targetBytes,
        targetLabel: activeTargetLabel,
        outName: `${baseName}-compressed.${imgRes.outExt}`
      }
    };
  }

  async function startCompressionFlow(forceAllowBlur = false, targetItemId = null) {
    if (!state.items.length || state.isLoading) return;
    const token = ++state.jobToken;
    const convertDocToPdf = $("#convertDocToPdfChk").checked;
    const convertImgToPdf = $("#convertImgToPdfChk").checked;
    const mergeImages = $("#mergeImagesChk").checked;
    const autoDownload = $("#autoDownloadChk").checked;
    const pageRangeStr = $("#enablePageRangeChk").checked ? ($("#pageRangeInput").value || "").trim() : "";
    const activeTargetLabel = getTargetLabelForConfig(getActiveTargetConfig());
    $("#compromiseCard").hidden = true;

    const pendingItems = state.items.filter((it) => !it.result);
    let itemsToProcess;
    if (targetItemId !== null) {
      const targetItem = state.items.find((it) => it.id === targetItemId);
      itemsToProcess = targetItem ? [targetItem] : [];
    } else if (pendingItems.length > 0) {
      itemsToProcess = pendingItems;
    } else {
      const selected = state.items.find((it) => it.id === state.selectedId) || state.items[0];
      itemsToProcess = selected ? [selected] : [];
    }

    if (!itemsToProcess.length) return;
    state.lastRunTargetId = targetItemId;

    const batchStartTime = performance.now();
    startLiveTimer(estimateBatchSeconds(itemsToProcess));

    try {
      const imageItems = itemsToProcess.filter((it) => it.kind === "img");
      if (mergeImages && imageItems.length >= 2) {
        const mergeOutcome = await handleMergeImagesFlow(
          imageItems,
          itemsToProcess,
          forceAllowBlur,
          activeTargetLabel,
          autoDownload,
          token
        );
        if (mergeOutcome.pausedForWarning || !mergeOutcome.remainingToRun.length) return;
        itemsToProcess = mergeOutcome.remainingToRun;
      }

      for (const item of itemsToProcess) {
        if (!item.result) item.status = "queued";
      }
      renderAll();

      const processedItems = [];

      for (const item of itemsToProcess) {
        if (token !== state.jobToken || !state.items.includes(item)) return;

        const origSize = getItemOrigSize(item);
        const itemCfg = item.targetConfig || state.defaultTarget;
        const targetBytes = getTargetBytesForConfig(itemCfg, origSize);
        const itemTargetLabel = getTargetLabelForConfig(itemCfg);

        // Release previous result before re-compressing
        if (!state.pendingSafeOverrides.has(item.id) && item.result) {
          if (item.result.previewUrl && item.result.previewUrl !== item.origUrl) {
            URL.revokeObjectURL(item.result.previewUrl);
          }
          if (item.result.optPdf && item.result.optPdf.cache) {
            item.result.optPdf.cache.clear();
          }
          item.result = null;
        }

        item.status = "processing";
        renderAll();

        // Apply safe-size override if user clicked "Use Safe Zero-Blur Size"
        if (state.pendingSafeOverrides.has(item.id)) {
          const safe = state.pendingSafeOverrides.get(item.id);
          state.pendingSafeOverrides.delete(item.id);
          const isPdf = safe.blob.type === "application/pdf";
          const optPdf = isPdf ? await openPdfSession(await safe.blob.arrayBuffer()) : null;
          item.result = {
            blob: safe.blob,
            optPdf,
            previewUrl: !isPdf && item.kind === "img" ? URL.createObjectURL(safe.blob) : "",
            method: safe.method,
            durationSec: 0.1,
            fits: true,
            targetBytes: safe.blob.size,
            targetLabel: "Zero-Blur Safe",
            outName: safe.outName
          };
          item.status = "ok";
          processedItems.push(item);
          renderAll();
          continue;
        }

        let outcome;
        if (item.kind === "pdf" || (item.kind === "docx" && convertDocToPdf)) {
          outcome = await compressPdfItem(item, origSize, targetBytes, forceAllowBlur, pageRangeStr, itemTargetLabel);
        } else if (item.kind === "docx") {
          outcome = await compressDocxItem(item, origSize, targetBytes, forceAllowBlur, itemTargetLabel);
        } else {
          outcome = await compressImageItem(item, origSize, targetBytes, forceAllowBlur, convertImgToPdf, itemTargetLabel);
        }

        if (outcome.paused) return;
        if (token !== state.jobToken || !state.items.includes(item)) return;

        item.result = outcome.result;
        item.status = outcome.result.fits ? "ok" : "warn";
        processedItems.push(item);
        renderAll();
      }

      if (token === state.jobToken) {
        const totalElapsed = (performance.now() - batchStartTime) / 1000;
        updateProgress(100, `Completed in ${formatDuration(totalElapsed)}!`);
        $("#statusMsg").textContent =
          `Compression complete in ${formatDuration(totalElapsed)}. Ready to inspect or download.`;

        if (autoDownload && processedItems.length === 1 && processedItems[0].result) {
          triggerDownload(processedItems[0].result.blob, processedItems[0].result.outName);
        } else if (autoDownload && processedItems.length > 1) {
          await downloadAllZip();
        }

        setTimeout(() => {
          if (token === state.jobToken) updateProgress(null);
        }, 2200);
      }
    } catch (err) {
      console.error(err);
      if (token === state.jobToken) {
        updateProgress(null);
        for (const it of state.items) {
          if (it.status === "queued" || it.status === "processing") it.status = "ready";
        }
        renderAll();
        $("#statusMsg").textContent =
          `Compression error: ${err && err.message ? err.message : "Could not compress this file."}`;
      }
    }
  }

  /* -------------------------------------------------------------------
     6. Queue, Summary & Side-by-Side Clarity Inspector
     ------------------------------------------------------------------- */

  function updateTargetPreview() {
    const box = $("#targetPreviewBox");
    const current = getSelectedItem();
    if (!current) {
      box.hidden = true;
      return;
    }
    const orig = getItemOrigSize(current);
    const target = getTargetBytesForItem(current);
    const actualPct = Math.max(0, (1 - target / Math.max(1, orig)) * 100).toFixed(1);
    box.hidden = false;
    $("#targetPreviewLabel").textContent = `Target for ${current.file.name}:`;
    $("#targetPreviewText").textContent =
      `${formatBytes(orig)} → ${formatBytes(target)} (${actualPct}% reduction)`;
    $("#applyAllTargetBtn").hidden = state.items.length < 2;
  }

  function updateEstimateBanner() {
    updateTargetPreview();
    if (!state.items.length) return;
    const est = formatDuration(estimateBatchSeconds(state.items));
    $("#statusMsg").textContent =
      `${state.items.length} file(s) ready · Estimated time: ~${est}. Click Step 3 to compress.`;
  }

  function renderBatchReport() {
    const completed = state.items.filter((it) => it.result && it.result.blob);
    const box = $("#batchReportBox");
    if (!completed.length) {
      box.hidden = true;
      return;
    }
    const totalOrig = completed.reduce((s, it) => s + getItemOrigSize(it), 0);
    const totalOut = completed.reduce((s, it) => s + it.result.blob.size, 0);
    const savedBytes = Math.max(0, totalOrig - totalOut);
    const savedPct = totalOrig > 0 ? ((savedBytes / totalOrig) * 100).toFixed(1) : "0.0";

    box.hidden = false;
    $("#repFiles").textContent = `${completed.length} / ${state.items.length}`;
    $("#repOrig").textContent = formatBytes(totalOrig);
    $("#repOut").textContent = formatBytes(totalOut);
    $("#repSaved").textContent = `${formatBytes(savedBytes)} (${savedPct}%)`;
  }

  function renderAll() {
    const hasItems = state.items.length > 0;
    const hasPdf = state.items.some((it) => it.kind === "pdf");
    const hasDocx = state.items.some((it) => it.kind === "docx");
    const imgCount = state.items.filter((it) => it.kind === "img").length;
    const pendingCount = state.items.filter((it) => !it.result).length;

    $("#compressBtn").disabled = !hasItems || state.isLoading;
    if (pendingCount > 0) {
      $("#compressBtn").textContent = `Step 3: Compress Pending File(s) (${pendingCount}) & Download`;
    } else if (hasItems) {
      $("#compressBtn").textContent =
        state.items.length === 1
          ? "Step 3: Re-compress File to New Target"
          : "Step 3: Re-compress Selected File to New Target";
    } else {
      $("#compressBtn").textContent = "Step 3: Compress to Exact Target & Download";
    }

    $("#summaryCard").hidden = !hasItems;
    $("#compareCard").hidden = !hasItems;
    $("#queueCard").hidden = !hasItems;
    $("#pageRangeToggleRow").hidden = !hasPdf;
    $("#pageRangeBox").hidden = !hasPdf || !$("#enablePageRangeChk").checked;
    $("#docToPdfRow").hidden = !hasDocx;
    $("#imgToPdfRow").hidden = imgCount === 0;
    $("#mergeImagesRow").hidden = imgCount < 2;

    updateTargetPreview();
    if (!hasItems) return;

    renderBatchReport();

    $("#queueBody").innerHTML = state.items
      .map((it) => {
        const origBytes = getItemOrigSize(it);
        const selClass = it.id === state.selectedId ? "selected" : "";
        const tag = it.kind === "pdf" ? `${it.sourceLabel} · ${it.pageCount}p` : it.sourceLabel;
        const cfgLabel = getTargetLabelForConfig(it.targetConfig || state.defaultTarget);
        const rowTarget = it.result ? it.result.targetLabel || formatBytes(it.result.targetBytes) : cfgLabel;
        const outText = it.result ? formatBytes(it.result.blob.size) : "Pending…";
        const savedPct = it.result
          ? `${Math.max(0, (1 - it.result.blob.size / Math.max(1, origBytes)) * 100).toFixed(1)}% off`
          : "";
        const statusText = it.result
          ? `${savedPct} · ${it.result.method}`
          : it.status === "processing"
          ? "Compressing…"
          : `Ready (~${formatDuration(estimateBatchSeconds([it]))})`;
        const disabled = it.result ? "" : "disabled";
        const rerunBtn = it.result
          ? `<button type="button" class="btn-secondary" data-rerun="${it.id}" title="Re-compress only this file with current Step 2 setting">Re-run</button>`
          : "";
        return `
          <tr data-id="${it.id}" class="${selClass}">
            <td class="file-cell" title="${escapeHtml(it.file.name)}">
              <span class="kind-tag">${tag}</span>${escapeHtml(it.file.name)}
            </td>
            <td><span class="kind-tag">${escapeHtml(rowTarget)}</span></td>
            <td>${formatBytes(origBytes)}</td>
            <td>${outText}</td>
            <td>${escapeHtml(statusText)}</td>
            <td class="act-cell">
              <button type="button" class="btn-secondary" data-dl="${it.id}" ${disabled}>Download</button>
              ${rerunBtn}
              <button type="button" class="btn-outline-danger" data-rm="${it.id}">Remove</button>
            </td>
          </tr>
        `;
      })
      .join("");

    const current = state.items.find((it) => it.id === state.selectedId) || state.items[0];
    if (current) {
      state.selectedId = current.id;
      renderSelectedDetail(current);
    }
  }

  async function renderActivePagePair(item) {
    const beforeScroller = $("#beforeScroller");
    const afterScroller = $("#afterScroller");
    const pageWrap = $("#pageSelectWrap");

    const isPdfOutput = item.result && item.result.optPdf;
    if (item.kind === "docx" && !item.origPdf && !isPdfOutput) {
      pageWrap.hidden = true;
      const origSize = getItemOrigSize(item);
      const outSize = item.result ? item.result.blob.size : origSize;
      const savedPct = ((1 - outSize / Math.max(1, origSize)) * 100).toFixed(1);

      beforeScroller.innerHTML = `
        <div class="doc-preview-box">
          <h3>Original ${escapeHtml(item.sourceLabel)} Document</h3>
          <div><strong>File:</strong> ${escapeHtml(item.file.name)}</div>
          <div><strong>Size:</strong> ${formatBytes(origSize)}</div>
          <p class="muted">Full Word XML, styles, tables &amp; formatting intact.</p>
        </div>
      `;
      afterScroller.innerHTML = item.result
        ? `
          <div class="doc-preview-box">
            <h3>Compressed ${escapeHtml(item.result.outName)}</h3>
            <div><strong>Output Size:</strong> ${formatBytes(outSize)} (${savedPct}% smaller)</div>
            <div><strong>Method:</strong> ${escapeHtml(item.result.method)}</div>
            <p class="muted" style="margin-top:8px;">Document formatting, fonts, tables &amp; layout are 100% preserved.</p>
          </div>
        `
        : `<div class="doc-preview-box"><p class="muted">Click Step 3 to compress this document.</p></div>`;
      return;
    }

    const pageCount = item.pageCount || 1;
    const pageNum = Math.min(pageCount, Math.max(1, state.activePage || 1));
    state.activePage = pageNum;
    const pageSelect = $("#pageSelect");

    if (pageCount > 1) {
      pageWrap.hidden = false;
      if (pageSelect.dataset.itemId !== String(item.id) || pageSelect.options.length !== pageCount) {
        pageSelect.innerHTML = Array.from({ length: pageCount }, (_, i) =>
          `<option value="${i + 1}">Page ${i + 1} of ${pageCount}</option>`
        ).join("");
        pageSelect.dataset.itemId = String(item.id);
      }
      pageSelect.value = String(pageNum);
    } else {
      pageWrap.hidden = true;
    }

    let beforeUrl = "";
    let afterUrl = "";

    if (item.kind === "img") {
      beforeUrl = item.origUrl;
      afterUrl = item.result && item.result.optPdf
        ? await getRenderedPageDataUrl(item.result.optPdf, 1)
        : (item.result && item.result.previewUrl) || item.origUrl;
    } else {
      beforeUrl = await getRenderedPageDataUrl(item.origPdf, pageNum);
      const afterSession = (item.result && item.result.optPdf) || item.origPdf;
      afterUrl = await getRenderedPageDataUrl(afterSession, pageNum);
    }

    if (state.selectedId !== item.id || state.activePage !== pageNum) return;

    beforeScroller.innerHTML = `
      <div class="page-card" data-side="before" data-page="${pageNum}">
        <span class="page-tag">Page ${pageNum} of ${pageCount}</span>
        <img src="${beforeUrl}" alt="Original page ${pageNum}" draggable="false" />
        <div class="loupe"></div>
      </div>
    `;

    afterScroller.innerHTML = `
      <div class="page-card" data-side="after" data-page="${pageNum}">
        <span class="page-tag">${item.result ? "Compressed" : "Preview"} · Page ${pageNum}</span>
        <img src="${afterUrl}" alt="Compressed page ${pageNum}" draggable="false" />
        <div class="loupe"></div>
      </div>
    `;
  }

  function renderSelectedDetail(item) {
    const origSize = getItemOrigSize(item);
    const targetBytes = (item.result && item.result.targetBytes) || getTargetBytesForItem(item);
    const isReadyOnly = !item.result && item.status === "ready";
    const busy = item.status === "queued" || item.status === "processing";
    const estItemTime = formatDuration(estimateBatchSeconds([item]));
    const imgW = item.srcs && item.srcs[0] ? item.srcs[0].naturalWidth || item.srcs[0].width : 0;
    const imgH = item.srcs && item.srcs[0] ? item.srcs[0].naturalHeight || item.srcs[0].height : 0;

    $("#selectedTitle").textContent = item.file.name;
    $("#selectedMeta").textContent =
      item.kind === "pdf"
        ? `${item.sourceLabel} · ${item.pageCount} page(s) · Target: ${formatBytes(targetBytes)}`
        : item.kind === "img"
        ? `Image · ${imgW} × ${imgH} px · Target: ${formatBytes(targetBytes)}`
        : `${item.sourceLabel} Document · Target: ${formatBytes(targetBytes)}`;

    $("#kpiOrig").textContent = formatBytes(origSize);
    $("#meterRight").textContent = `Target: ${formatBytes(targetBytes)}`;

    const badge = $("#stateBadge");
    const fill = $("#meterFill");
    const note = $("#detailNote");
    const dlBtn = $("#downloadSelectedBtn");

    if (isReadyOnly) {
      dlBtn.hidden = true;
      badge.textContent = `Est. ~${estItemTime}`;
      badge.className = "badge warn";
      $("#kpiOut").textContent = "Pending";
      $("#kpiSaved").textContent = "—";
      $("#kpiSpec").textContent = `Est. ~${estItemTime}`;
      $("#meterLeft").textContent = `Original: ${formatBytes(origSize)}`;
      fill.style.width = "0%";
      fill.className = "meter-fill";
      note.textContent = `Ready to reduce from ${formatBytes(origSize)} to ${formatBytes(targetBytes)}. Click Step 3 to start.`;
      note.hidden = false;
    } else if (busy) {
      dlBtn.hidden = true;
      badge.textContent = "Compressing…";
      badge.className = "badge busy";
      $("#kpiOut").textContent = "—";
      $("#kpiSaved").textContent = "—";
      $("#kpiSpec").textContent = "Running…";
      $("#meterLeft").textContent = "Processing…";
      fill.style.width = "0%";
      fill.className = "meter-fill";
      note.hidden = true;
    } else {
      const res = item.result;
      dlBtn.hidden = false;
      dlBtn.onclick = () => triggerDownload(res.blob, res.outName);

      const outBytes = res.blob.size;
      const savedPct = ((1 - outBytes / Math.max(1, origSize)) * 100).toFixed(1);
      const ratio = outBytes / targetBytes;
      const timeTag = formatDuration(res.durationSec);

      $("#kpiOut").textContent = formatBytes(outBytes);
      $("#kpiSaved").textContent = `${Math.max(0, parseFloat(savedPct))}%`;
      $("#kpiSpec").textContent = `${res.method} · ${timeTag}`;

      $("#meterLeft").textContent = `${formatBytes(outBytes)} (${Math.round(ratio * 100)}% of target)`;
      fill.style.width = `${Math.min(100, ratio * 100)}%`;
      fill.className = `meter-fill${res.fits ? "" : " over"}`;

      badge.textContent = `${res.fits ? "Exact Target Met" : "Safe Min Size"} (${timeTag})`;
      badge.className = `badge ${res.fits ? "ok" : "warn"}`;
      note.hidden = true;
    }

    renderActivePagePair(item);
  }

  function setupPageInspector() {
    const beforeScroller = $("#beforeScroller");
    const afterScroller = $("#afterScroller");
    const getZoom = () => parseFloat($("#zoomRange").value);

    $("#pageSelect").addEventListener("change", (e) => {
      state.activePage = parseInt(e.target.value, 10) || 1;
      const current = state.items.find((it) => it.id === state.selectedId);
      if (current) renderActivePagePair(current);
    });

    const hideAllLoupes = () => {
      document.querySelectorAll(".loupe").forEach((l) => {
        l.style.display = "none";
      });
    };

    [beforeScroller, afterScroller].forEach((scroller) => {
      scroller.addEventListener("mousemove", (e) => {
        const card = e.target.closest(".page-card");
        if (!card) {
          hideAllLoupes();
          return;
        }
        const rect = card.getBoundingClientRect();
        if (!rect.width || !rect.height) return;

        const fx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
        const fy = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
        const z = getZoom();
        const bCard = beforeScroller.querySelector(".page-card");
        const aCard = afterScroller.querySelector(".page-card");

        hideAllLoupes();
        [bCard, aCard].forEach((pCard) => {
          if (!pCard) return;
          const img = pCard.querySelector("img");
          const loupe = pCard.querySelector(".loupe");
          if (!img || !img.src || !loupe) return;

          const pRect = pCard.getBoundingClientRect();
          const size = 150;
          loupe.style.display = "block";
          loupe.style.left = `${fx * pRect.width - size / 2}px`;
          loupe.style.top = `${fy * pRect.height - size / 2}px`;
          loupe.style.backgroundImage = `url("${img.src}")`;
          loupe.style.backgroundSize = `${pRect.width * z}px ${pRect.height * z}px`;
          loupe.style.backgroundPosition = `${size / 2 - fx * pRect.width * z}px ${
            size / 2 - fy * pRect.height * z
          }px`;
        });
      });

      scroller.addEventListener("mouseleave", hideAllLoupes);
    });

    $("#zoomRange").addEventListener("input", () => {
      $("#zoomOut").textContent = `${getZoom()}×`;
    });
  }

  function disposeItem(item) {
    if (item.origUrl) URL.revokeObjectURL(item.origUrl);
    if (item.fullOrigPdf && item.fullOrigPdf.cache) item.fullOrigPdf.cache.clear();
    if (item.origPdf && item.origPdf.cache) item.origPdf.cache.clear();
    if (Array.isArray(item.srcs)) {
      item.srcs.forEach((s) => {
        if (s && typeof s.close === "function") s.close();
      });
    }
    if (item.result) {
      if (item.result.previewUrl && item.result.previewUrl !== item.origUrl) {
        URL.revokeObjectURL(item.result.previewUrl);
      }
      if (item.result.optPdf && item.result.optPdf.cache) {
        item.result.optPdf.cache.clear();
      }
    }
  }

  function removeItem(id) {
    const idx = state.items.findIndex((it) => it.id === id);
    if (idx === -1) return;
    disposeItem(state.items[idx]);
    state.items.splice(idx, 1);
    state.pendingSafeOverrides.delete(id);
    if (state.selectedId === id) {
      state.selectedId = state.items[0] ? state.items[0].id : null;
      state.activePage = 1;
      syncControlsFromTargetConfig(getActiveTargetConfig());
    }
    if (!state.items.length) {
      updateProgress(null);
      $("#compromiseCard").hidden = true;
      $("#statusMsg").textContent = "";
      $("#beforeScroller").innerHTML = "";
      $("#afterScroller").innerHTML = "";
    } else {
      updateEstimateBanner();
    }
    renderAll();
  }

  function clearAllItems() {
    state.jobToken++;
    state.items.forEach(disposeItem);
    state.items = [];
    state.selectedId = null;
    state.activePage = 1;
    state.pendingSafeOverrides.clear();
    updateProgress(null);
    $("#compromiseCard").hidden = true;
    $("#limitAlert").hidden = true;
    $("#enablePageRangeChk").checked = false;
    $("#pageRangeInput").value = "";
    $("#statusMsg").textContent = "";
    $("#beforeScroller").innerHTML = "";
    $("#afterScroller").innerHTML = "";
    renderAll();
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  async function downloadAllZip() {
    const ready = state.items.filter((it) => it.result && it.result.blob);
    if (!ready.length) return;

    const usedNames = new Set();
    const zipEntries = [];

    for (const it of ready) {
      let name = it.result.outName;
      let counter = 1;
      while (usedNames.has(name)) {
        name = it.result.outName.replace(/(\.[^.]+)$/, `-${counter++}$1`);
      }
      usedNames.add(name);
      const bytes = new Uint8Array(await it.result.blob.arrayBuffer());
      zipEntries.push({ name, data: bytes });
    }

    const zipBlob = await SizeLockEngine.buildZipBlob(zipEntries, true);
    triggerDownload(zipBlob, "compressed-files.zip");
  }

  function clearItemResult(item) {
    if (!item || !item.result) return;
    if (item.result.previewUrl && item.result.previewUrl !== item.origUrl) {
      URL.revokeObjectURL(item.result.previewUrl);
    }
    if (item.result.optPdf && item.result.optPdf.cache) {
      item.result.optPdf.cache.clear();
    }
    item.result = null;
    item.status = "ready";
  }

  function updateSelectedTargetConfig(patch) {
    const selected = getSelectedItem();
    if (selected) {
      selected.targetConfig = cloneTargetConfig({ ...(selected.targetConfig || state.defaultTarget), ...patch });
      if (selected.result && getTargetLabelForConfig(selected.targetConfig) !== selected.result.targetLabel) {
        clearItemResult(selected);
      }
    }
    state.defaultTarget = cloneTargetConfig({ ...state.defaultTarget, ...patch });
    syncControlsFromTargetConfig(getActiveTargetConfig());
    $("#compromiseCard").hidden = true;
    updateEstimateBanner();
    renderAll();
  }

  function setReductionPct(val) {
    const clamped = Math.min(MAX_REDUCTION_PCT, Math.max(MIN_REDUCTION_PCT, Math.round(Number(val) || 50)));
    updateSelectedTargetConfig({ mode: "pct", reductionPct: clamped });
  }

  function switchTargetMode(mode) {
    updateSelectedTargetConfig({ mode: mode === "size" ? "size" : "pct" });
  }

  /* -------------------------------------------------------------------
     7. Event Listeners
     ------------------------------------------------------------------- */

  const dropZone = $("#dropZone");
  const fileInput = $("#fileInput");
  const chooseFileBtn = $("#chooseFileBtn");

  $("#dismissAlertBtn").addEventListener("click", () => {
    $("#limitAlert").hidden = true;
  });

  fileInput.addEventListener("click", (e) => e.stopPropagation());
  if (chooseFileBtn) {
    chooseFileBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      fileInput.click();
    });
  }

  dropZone.addEventListener("click", (e) => {
    if (e.target === fileInput || e.target === chooseFileBtn) return;
    fileInput.click();
  });
  dropZone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });

  fileInput.addEventListener("change", (e) => {
    if (e.target.files && e.target.files.length) handleFiles(e.target.files);
    e.target.value = "";
  });

  ["dragenter", "dragover"].forEach((ev) => {
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach((ev) => {
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.remove("drag-over");
    });
  });
  dropZone.addEventListener("drop", (e) => {
    if (e.dataTransfer && e.dataTransfer.files) handleFiles(e.dataTransfer.files);
  });

  $("#tabPct").addEventListener("click", () => switchTargetMode("pct"));
  $("#tabSize").addEventListener("click", () => switchTargetMode("size"));

  $("#pctRange").addEventListener("input", (e) => setReductionPct(e.target.value));
  $("#pctInput").addEventListener("input", (e) => {
    const num = Number(e.target.value);
    if (Number.isFinite(num) && num >= MIN_REDUCTION_PCT) {
      setReductionPct(Math.min(MAX_REDUCTION_PCT, num));
    }
  });
  $("#pctInput").addEventListener("change", (e) => setReductionPct(e.target.value));

  document.querySelectorAll("#pctModePanel .chip").forEach((btn) => {
    btn.addEventListener("click", () => setReductionPct(btn.dataset.pct));
  });

  document.querySelectorAll("#sizeModePanel .chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      updateSelectedTargetConfig({
        mode: "size",
        targetVal: btn.dataset.val,
        targetUnit: btn.dataset.unit
      });
    });
  });

  $("#targetVal").addEventListener("input", () => {
    updateSelectedTargetConfig({
      mode: "size",
      targetVal: $("#targetVal").value,
      targetUnit: $("#targetUnit").value
    });
  });

  $("#targetUnit").addEventListener("change", () => {
    updateSelectedTargetConfig({
      mode: "size",
      targetVal: $("#targetVal").value,
      targetUnit: $("#targetUnit").value
    });
  });

  $("#applyAllTargetBtn").addEventListener("click", () => {
    const active = cloneTargetConfig(getActiveTargetConfig());
    const activeLabel = getTargetLabelForConfig(active);
    state.items.forEach((it) => {
      it.targetConfig = cloneTargetConfig(active);
      if (it.result && it.result.targetLabel !== activeLabel) {
        clearItemResult(it);
      }
    });
    updateEstimateBanner();
    renderAll();
    $("#statusMsg").textContent = `Applied ${activeLabel} to all ${state.items.length} file(s).`;
  });

  $("#enablePageRangeChk").addEventListener("change", () => renderAll());
  $("#compressBtn").addEventListener("click", () => startCompressionFlow(false));
  $("#proceedCompromiseBtn").addEventListener("click", () =>
    startCompressionFlow(true, state.lastRunTargetId ?? null)
  );

  $("#queueBody").addEventListener("click", (e) => {
    const rmBtn = e.target.closest("[data-rm]");
    if (rmBtn) {
      removeItem(parseInt(rmBtn.dataset.rm, 10));
      return;
    }

    const rerunBtn = e.target.closest("[data-rerun]");
    if (rerunBtn) {
      const id = parseInt(rerunBtn.dataset.rerun, 10);
      state.selectedId = id;
      startCompressionFlow(false, id);
      return;
    }

    const dlBtn = e.target.closest("[data-dl]");
    if (dlBtn) {
      const id = parseInt(dlBtn.dataset.dl, 10);
      const item = state.items.find((it) => it.id === id);
      if (item && item.result) triggerDownload(item.result.blob, item.result.outName);
      return;
    }

    const row = e.target.closest("tr[data-id]");
    if (row) {
      state.selectedId = parseInt(row.dataset.id, 10);
      state.activePage = 1;
      syncControlsFromTargetConfig(getActiveTargetConfig());
      renderAll();
    }
  });

  $("#zipBtn").addEventListener("click", downloadAllZip);
  $("#clearBtn").addEventListener("click", clearAllItems);

  setupPageInspector();
})();
