/* =====================================================================
   compressor.js — Fast Exact-Target Zero-Blur Compression Engine
   =====================================================================
   Supports:
   - PDF:   Lossless stream deflation + sample-calibrated media encoding
            (preserves vector text & layout; parallel off-DOM processing)
   - DOCX:  Native ZIP repack + sample-calibrated word/media compression
   - Image: Full-resolution quality binary search (Zero-Blur Zone >= 68%)
   ===================================================================== */

const SizeLockEngine = (() => {
  const ZERO_BLUR_MIN_QUALITY = 0.68;
  const MAX_SEARCH_STEPS = 6;
  const BATCH_CONCURRENCY = 4;
  const SKIP_DEFLATE_EXT_RE = /\.(jpe?g|png|webp|gif|zip|gz|7z|mp4|mp3|woff2?)$/i;

  const yieldToMain = () => new Promise((resolve) => setTimeout(resolve, 0));
  const clamp = (val, min, max) => Math.min(max, Math.max(min, val));

  // Run async work in small parallel batches so UI stays responsive
  async function runInBatches(items, concurrency, workerFn, onBatchDone) {
    const results = new Array(items.length);
    for (let start = 0; start < items.length; start += concurrency) {
      const end = Math.min(items.length, start + concurrency);
      const slicePromises = [];
      for (let i = start; i < end; i++) {
        slicePromises.push(
          Promise.resolve(workerFn(items[i], i)).then((res) => {
            results[i] = res;
          })
        );
      }
      await Promise.all(slicePromises);
      if (onBatchDone) onBatchDone(end, items.length);
      await yieldToMain();
    }
    return results;
  }

  /* ---------------------------------------------------------------------
     1. Image / Canvas Helpers (OffscreenCanvas + ImageBitmap for speed)
     --------------------------------------------------------------------- */

  async function loadDrawableFromBlob(blob) {
    if (typeof createImageBitmap === "function") {
      try {
        return await createImageBitmap(blob);
      } catch (_) {
        // Fallback to HTMLImageElement below
      }
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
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

  function releaseDrawable(drawable) {
    if (drawable && typeof drawable.close === "function") {
      try {
        drawable.close();
      } catch (_) {
        // Ignore already-closed ImageBitmap
      }
    }
  }

  function getDrawableSize(src) {
    return {
      width: src.naturalWidth || src.width || 1,
      height: src.naturalHeight || src.height || 1
    };
  }

  function hasAlphaTransparency(src) {
    const { width: srcW, height: srcH } = getDrawableSize(src);
    const w = Math.min(256, srcW);
    const h = Math.min(256, srcH);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(src, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 250) return true;
    }
    return false;
  }

  async function encodeCanvas(src, scale, quality, mime = "image/jpeg", keepAlpha = false) {
    const { width: srcW, height: srcH } = getDrawableSize(src);
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));

    const drawToContext = (ctx) => {
      if (!keepAlpha) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(src, 0, 0, w, h);
    };

    // Prefer OffscreenCanvas to avoid DOM allocation overhead
    if (typeof OffscreenCanvas !== "undefined") {
      try {
        const offscreen = new OffscreenCanvas(w, h);
        const ctx = offscreen.getContext("2d");
        drawToContext(ctx);
        if (typeof offscreen.convertToBlob === "function") {
          const blob = await offscreen.convertToBlob({ type: mime, quality });
          if (blob) return { blob, w, h };
        }
      } catch (_) {
        // Fallback to standard HTMLCanvasElement
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    drawToContext(canvas.getContext("2d"));

    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            reject(new Error("Canvas image encoding failed."));
            return;
          }
          resolve({ blob, w, h });
        },
        mime,
        quality
      );
    });
  }

  /* ---------------------------------------------------------------------
     2. Native CompressionStream & Fast ZIP Reader / Writer
     --------------------------------------------------------------------- */

  async function streamTransform(bytes, format, mode) {
    const Ctor = mode === "compress" ? window.CompressionStream : window.DecompressionStream;
    if (typeof Ctor !== "function") return null;
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new Ctor(format));
      const buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    } catch (_) {
      return null;
    }
  }

  const deflateRaw = (bytes) => streamTransform(bytes, "deflate-raw", "compress");
  const inflateRaw = (bytes) => streamTransform(bytes, "deflate-raw", "decompress");
  const deflateZlib = (bytes) => streamTransform(bytes, "deflate", "compress");

  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[n] = c;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = ~0;
    for (let i = 0; i < bytes.length; i++) {
      crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    }
    return ~crc >>> 0;
  }

  async function buildZipBlob(files, useDeflate = true) {
    const encoder = new TextEncoder();

    // Compress eligible entries in parallel (skip already-compressed media like JPG/PNG/WebP)
    const prepared = await runInBatches(files, 6, async (f) => {
      const nameBytes = encoder.encode(f.name);
      const rawData = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
      const crc = crc32(rawData);
      const uncompressedSize = rawData.length;

      let method = 0;
      let payload = rawData;

      const shouldDeflate =
        useDeflate && uncompressedSize > 64 && !SKIP_DEFLATE_EXT_RE.test(f.name);
      if (shouldDeflate) {
        const compressed = await deflateRaw(rawData);
        if (compressed && compressed.length < uncompressedSize) {
          method = 8;
          payload = compressed;
        }
      }

      return { nameBytes, crc, uncompressedSize, method, payload };
    });

    const parts = [];
    const centralDir = [];
    let offset = 0;

    for (const item of prepared) {
      const compressedSize = item.payload.length;
      const nameLen = item.nameBytes.length;

      const localHeader = new DataView(new ArrayBuffer(30));
      localHeader.setUint32(0, 0x04034b50, true);
      localHeader.setUint16(4, 20, true);
      localHeader.setUint16(6, 0x0800, true);
      localHeader.setUint16(8, item.method, true);
      localHeader.setUint32(14, item.crc, true);
      localHeader.setUint32(18, compressedSize, true);
      localHeader.setUint32(22, item.uncompressedSize, true);
      localHeader.setUint16(26, nameLen, true);
      parts.push(new Uint8Array(localHeader.buffer), item.nameBytes, item.payload);

      const cdHeader = new DataView(new ArrayBuffer(46));
      cdHeader.setUint32(0, 0x02014b50, true);
      cdHeader.setUint16(4, 20, true);
      cdHeader.setUint16(6, 20, true);
      cdHeader.setUint16(8, 0x0800, true);
      cdHeader.setUint16(10, item.method, true);
      cdHeader.setUint32(16, item.crc, true);
      cdHeader.setUint32(20, compressedSize, true);
      cdHeader.setUint32(24, item.uncompressedSize, true);
      cdHeader.setUint16(28, nameLen, true);
      cdHeader.setUint32(42, offset, true);
      centralDir.push(new Uint8Array(cdHeader.buffer), item.nameBytes);

      offset += 30 + nameLen + compressedSize;
    }

    const cdSize = centralDir.reduce((acc, chunk) => acc + chunk.length, 0);
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, prepared.length, true);
    eocd.setUint16(10, prepared.length, true);
    eocd.setUint32(12, cdSize, true);
    eocd.setUint32(16, offset, true);

    return new Blob([...parts, ...centralDir, new Uint8Array(eocd.buffer)], {
      type: "application/zip"
    });
  }

  async function parseZipEntries(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    const minOff = Math.max(0, bytes.length - 65557);

    let eocdPos = -1;
    for (let i = bytes.length - 22; i >= minOff; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) throw new Error("Invalid ZIP/DOCX structure (EOCD missing).");

    const entryCount = view.getUint16(eocdPos + 10, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);
    const decoder = new TextDecoder();
    const rawEntries = [];
    let pos = cdOffset;

    for (let i = 0; i < entryCount; i++) {
      if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) {
        throw new Error("Corrupted ZIP/DOCX central directory.");
      }
      const method = view.getUint16(pos + 10, true);
      const compSize = view.getUint32(pos + 20, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localHeaderOffset = view.getUint32(pos + 42, true);
      const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      pos += 46 + nameLen + extraLen + commentLen;

      if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
        throw new Error(`Invalid local header for ${name}`);
      }
      const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
      const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const rawSlice = bytes.subarray(dataStart, dataStart + compSize);
      rawEntries.push({ name, method, rawSlice });
    }

    return runInBatches(rawEntries, 6, async (entry) => {
      if (entry.method === 0) {
        return { name: entry.name, data: new Uint8Array(entry.rawSlice) };
      }
      if (entry.method === 8) {
        const inflated = await inflateRaw(entry.rawSlice);
        if (!inflated) {
          throw new Error("Browser lacks deflate-raw decompression for native DOCX.");
        }
        return { name: entry.name, data: inflated };
      }
      throw new Error(`Unsupported ZIP compression method (${entry.method}) in ${entry.name}.`);
    });
  }

  /* ---------------------------------------------------------------------
     3. Standalone Image Optimizer (Zero-Blur Binary Search)
     --------------------------------------------------------------------- */

  async function calibrateImageAtScale(src, scale, qLow, qHigh, targetBytes, mime, keepAlpha) {
    const atFloor = await encodeCanvas(src, scale, qLow, mime, keepAlpha);
    if (atFloor.blob.size > targetBytes) {
      return { part: atFloor, quality: qLow, fits: false };
    }

    const atCeiling = await encodeCanvas(src, scale, qHigh, mime, keepAlpha);
    if (atCeiling.blob.size <= targetBytes) {
      return { part: atCeiling, quality: qHigh, fits: true };
    }

    let low = qLow;
    let high = qHigh;
    let bestPart = atFloor;
    let bestQ = qLow;

    for (let step = 0; step < MAX_SEARCH_STEPS; step++) {
      const mid = (low + high) / 2;
      const candidate = await encodeCanvas(src, scale, mid, mime, keepAlpha);
      if (candidate.blob.size <= targetBytes) {
        bestPart = candidate;
        bestQ = mid;
        low = mid;
      } else {
        high = mid;
      }
      if (high - low < 0.015) break;
    }

    return { part: bestPart, quality: bestQ, fits: true };
  }

  async function optimizeImageExact(src, origFile, targetBytes, allowBlur) {
    const extMatch = origFile.name.match(/\.([^.]+)$/);
    const origExt = extMatch ? extMatch[1].toLowerCase() : "jpg";

    if (origFile.size <= targetBytes) {
      return {
        blob: origFile,
        quality: 1,
        scale: 1,
        fits: true,
        blurRisk: false,
        outExt: origExt,
        method: "Original Already Within Target"
      };
    }

    const isTransparent =
      origExt === "png" || origExt === "webp" ? hasAlphaTransparency(src) : false;
    const mime = isTransparent || origExt === "webp" ? "image/webp" : "image/jpeg";
    const outExt = mime === "image/webp" ? "webp" : "jpg";

    // Phase 1: Full-resolution Zero-Blur zone (quality >= 68%)
    let zeroBlur = await calibrateImageAtScale(
      src,
      1.0,
      ZERO_BLUR_MIN_QUALITY,
      0.96,
      targetBytes,
      mime,
      isTransparent
    );

    // Avoid overshooting gentle targets (e.g. 10%-25% off) when 0.96 shrinks much smaller than target
    if (zeroBlur.fits && zeroBlur.part.blob.size < targetBytes * 0.88) {
      const highFine = await calibrateImageAtScale(
        src,
        1.0,
        0.96,
        0.995,
        targetBytes,
        mime,
        isTransparent
      );
      if (highFine.fits && highFine.part.blob.size > zeroBlur.part.blob.size) {
        zeroBlur = highFine;
      }
    }

    if (zeroBlur.fits) {
      return {
        blob: zeroBlur.part.blob,
        quality: zeroBlur.quality,
        scale: 1.0,
        fits: true,
        blurRisk: false,
        outExt,
        method: `Zero-Blur Full-Res (${Math.round(zeroBlur.quality * 100)}% Q)`
      };
    }

    if (!allowBlur) {
      return {
        blob: zeroBlur.part.blob,
        safeBlob: zeroBlur.part.blob,
        quality: zeroBlur.quality,
        scale: 1.0,
        fits: false,
        blurRisk: true,
        outExt,
        reason:
          "Keeping 100% original resolution without visible compression artifacts cannot reach this target."
      };
    }

    // Phase 2 (User confirmed blur warning): lower quality then scale
    const lowQFull = await calibrateImageAtScale(
      src,
      1.0,
      0.35,
      ZERO_BLUR_MIN_QUALITY,
      targetBytes,
      mime,
      isTransparent
    );
    if (lowQFull.fits) {
      return {
        blob: lowQFull.part.blob,
        quality: lowQFull.quality,
        scale: 1.0,
        fits: true,
        blurRisk: false,
        outExt,
        method: `Forced Quality (${Math.round(lowQFull.quality * 100)}% Q)`
      };
    }

    let best = lowQFull;
    let bestScale = 1.0;
    for (const s of [0.85, 0.72, 0.6, 0.48, 0.36]) {
      const attempt = await calibrateImageAtScale(src, s, 0.36, 0.74, targetBytes, mime, isTransparent);
      best = attempt;
      bestScale = s;
      if (attempt.fits) break;
    }

    return {
      blob: best.part.blob,
      quality: best.quality,
      scale: bestScale,
      fits: best.fits,
      blurRisk: false,
      outExt,
      method: `Scaled ${Math.round(bestScale * 100)}% · ${Math.round(best.quality * 100)}% Q`
    };
  }

  /* ---------------------------------------------------------------------
     4. Shared Sample-Based Media Calibration (Used by PDF & DOCX)
     --------------------------------------------------------------------- */

  function pickCalibrationSample(items, maxSampleSize = 8) {
    if (items.length <= maxSampleSize) return items;
    // Pick top 4 largest + 4 evenly spaced from the remaining items
    const topCount = Math.min(4, items.length);
    const sample = items.slice(0, topCount);
    const rest = items.slice(topCount);
    const restPick = maxSampleSize - topCount;
    for (let i = 0; i < restPick; i++) {
      const idx = Math.floor((i * rest.length) / restPick);
      sample.push(rest[idx]);
    }
    return sample;
  }

  async function encodeMediaSet(items, quality, maxDim, cacheMap, onProgress, label) {
    const cacheKeySuffix = `${quality.toFixed(3)}_${maxDim || 0}`;
    const results = new Array(items.length);

    await runInBatches(
      items,
      BATCH_CONCURRENCY,
      async (item, idx) => {
        const key = `${item.id}_${cacheKeySuffix}`;
        if (cacheMap && cacheMap.has(key)) {
          results[idx] = cacheMap.get(key);
          return;
        }

        const { width: srcW, height: srcH } = getDrawableSize(item.drawable);
        const longest = Math.max(srcW, srcH);
        const canScale = maxDim && longest > maxDim && !item.hasSMask;
        const scale = canScale ? maxDim / longest : 1.0;

        const enc = await encodeCanvas(item.drawable, scale, quality, "image/jpeg", false);
        const newBytes = new Uint8Array(await enc.blob.arrayBuffer());

        const packed =
          newBytes.length < item.origLen * 0.96
            ? { item, newBytes, w: enc.w, h: enc.h, finalLen: newBytes.length }
            : { item, newBytes: null, w: srcW, h: srcH, finalLen: item.origLen };

        if (cacheMap) cacheMap.set(key, packed);
        results[idx] = packed;
      },
      (done, total) => {
        if (onProgress) onProgress(done, total, label);
      }
    );

    let totalBytes = 0;
    for (const r of results) totalBytes += r.finalLen;
    return { encodedList: results, totalBytes };
  }

  // Predict best quality in [0.68, 0.92] using a tiny sample before doing 1 full pass
  async function calibrateQualityWithSample(items, imageBudget, totalOrigBytes, cacheMap, onProgress) {
    const sample = pickCalibrationSample(items, 8);
    const sampleOrigBytes = sample.reduce((s, it) => s + it.origLen, 0);
    const neededRatio = imageBudget / Math.max(1, totalOrigBytes);

    const floorSample = await encodeMediaSet(
      sample,
      ZERO_BLUR_MIN_QUALITY,
      null,
      cacheMap,
      onProgress,
      "Calibrating Zero-Blur floor"
    );
    const rFloor = floorSample.totalBytes / Math.max(1, sampleOrigBytes);

    // If sample floor already exceeds budget (with 5% buffer), floor won't fit
    if (rFloor > neededRatio * 1.05) {
      return { mode: "floor_exceeds", quality: ZERO_BLUR_MIN_QUALITY };
    }

    const highSample = await encodeMediaSet(
      sample,
      0.95,
      null,
      cacheMap,
      onProgress,
      "Calibrating crisp ceiling"
    );
    const rHigh = highSample.totalBytes / Math.max(1, sampleOrigBytes);

    // If even 95% shrinks more than needed, use selective largest-first compression
    if (rHigh <= neededRatio * 0.94 && items.length > 1) {
      return { mode: "selective", quality: 0.95 };
    }

    // Linearly interpolate quality between 0.68 and 0.95
    const span = Math.max(0.0001, rHigh - rFloor);
    const t = clamp((neededRatio - rFloor) / span, 0, 1);
    let bestQ = clamp(
      ZERO_BLUR_MIN_QUALITY + t * (0.95 - ZERO_BLUR_MIN_QUALITY) * 0.96,
      ZERO_BLUR_MIN_QUALITY,
      0.95
    );

    // One quick sample check if we used a subset, to refine accuracy
    if (sample.length < items.length && bestQ > ZERO_BLUR_MIN_QUALITY + 0.02) {
      const checkSample = await encodeMediaSet(sample, bestQ, null, cacheMap);
      const rCheck = checkSample.totalBytes / Math.max(1, sampleOrigBytes);
      if (rCheck > neededRatio) {
        bestQ = clamp(bestQ - 0.05, ZERO_BLUR_MIN_QUALITY, 0.95);
      }
    }

    return { mode: "full", quality: bestQ };
  }

  /* ---------------------------------------------------------------------
     5. Word (.docx) Native Optimizer & Converter
     --------------------------------------------------------------------- */

  async function optimizeDocxExact(arrayBuffer, targetBytes, allowBlur, onProgress) {
    const entries = await parseZipEntries(arrayBuffer);
    const mediaCandidates = [];

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (/^word\/media\/.+\.(jpe?g)$/i.test(e.name) && e.data.length > 8192) {
        mediaCandidates.push({ id: i, index: i, origBytes: e.data, origLen: e.data.length });
      }
    }

    // Sort largest-first for selective optimization
    mediaCandidates.sort((a, b) => b.origLen - a.origLen);

    // Fast lossless check first if no media or small reduction needed
    const losslessBlob = await buildZipBlob(entries, true);
    if (losslessBlob.size <= targetBytes) {
      return {
        blob: losslessBlob,
        fits: true,
        blurRisk: false,
        mediaCount: 0,
        method: "DOCX Lossless DEFLATE (100% Original Layout)"
      };
    }

    if (!mediaCandidates.length) {
      if (!allowBlur) {
        return {
          blob: losslessBlob,
          safeBlob: losslessBlob,
          fits: false,
          blurRisk: true,
          mediaCount: 0,
          reason:
            "This Word (.docx) file contains mostly text/XML already compressed with ZIP. Shrinking further without converting to PDF is not possible."
        };
      }
      return {
        blob: losslessBlob,
        fits: false,
        blurRisk: false,
        mediaCount: 0,
        method: "DOCX Max Lossless Reached"
      };
    }

    // Decode media images in parallel
    const mediaItems = (
      await runInBatches(mediaCandidates, BATCH_CONCURRENCY, async (m) => {
        try {
          const drawable = await loadDrawableFromBlob(new Blob([m.origBytes], { type: "image/jpeg" }));
          return { ...m, drawable, hasSMask: false };
        } catch (_) {
          return null;
        }
      })
    ).filter(Boolean);

    try {
      const totalMediaOrig = mediaItems.reduce((s, m) => s + m.origLen, 0);
      const overhead = Math.max(0, losslessBlob.size - totalMediaOrig);
      const mediaBudget = targetBytes - overhead;
      const cacheMap = new Map();

      const packAndBuild = async (encodedList) => {
        const cloned = entries.map((e) => ({ name: e.name, data: e.data }));
        let replaced = 0;
        for (const res of encodedList) {
          if (res && res.newBytes) {
            cloned[res.item.index].data = res.newBytes;
            replaced++;
          }
        }
        const blob = await buildZipBlob(cloned, true);
        return { blob, replaced };
      };

      const plan = await calibrateQualityWithSample(
        mediaItems,
        mediaBudget,
        totalMediaOrig,
        cacheMap,
        (d, t) => onProgress && onProgress(d, t)
      );

      // Selective mode: compress only largest images until hitting target
      if (plan.mode === "selective" && mediaBudget > 0) {
        const cloned = entries.map((e) => ({ name: e.name, data: e.data }));
        let estSize = losslessBlob.size;
        let touched = 0;
        for (const m of mediaItems) {
          if (estSize <= targetBytes * 0.99) break;
          const enc = await encodeCanvas(m.drawable, 1.0, 0.95, "image/jpeg", false);
          const newBytes = new Uint8Array(await enc.blob.arrayBuffer());
          if (newBytes.length < m.origLen) {
            cloned[m.index].data = newBytes;
            estSize -= m.origLen - newBytes.length;
            touched++;
          }
        }
        const selectiveBlob = await buildZipBlob(cloned, true);
        if (selectiveBlob.size <= targetBytes) {
          return {
            blob: selectiveBlob,
            fits: true,
            blurRisk: false,
            mediaCount: touched,
            method: `DOCX Exact Target · ${touched}/${mediaItems.length} Media (95% Q)`
          };
        }
      }

      // Single full pass at calibrated quality
      const pass = await encodeMediaSet(
        mediaItems,
        plan.quality,
        null,
        cacheMap,
        (d, t) => onProgress && onProgress(d, t),
        "Compressing Word media"
      );
      const built = await packAndBuild(pass.encodedList);

      if (built.blob.size <= targetBytes) {
        return {
          blob: built.blob,
          fits: true,
          blurRisk: false,
          mediaCount: built.replaced,
          method: `DOCX Native · ${built.replaced} Media (${Math.round(plan.quality * 100)}% Q)`
        };
      }

      // If calibrated quality overshot slightly, ensure we try floor (0.68) before warning
      let floorBuilt = built;
      if (plan.quality > ZERO_BLUR_MIN_QUALITY + 0.01) {
        const floorPass = await encodeMediaSet(mediaItems, ZERO_BLUR_MIN_QUALITY, null, cacheMap);
        floorBuilt = await packAndBuild(floorPass.encodedList);
        if (floorBuilt.blob.size <= targetBytes) {
          return {
            blob: floorBuilt.blob,
            fits: true,
            blurRisk: false,
            mediaCount: floorBuilt.replaced,
            method: `DOCX Native · ${floorBuilt.replaced} Media (68% Q)`
          };
        }
      }

      if (!allowBlur) {
        return {
          blob: floorBuilt.blob,
          safeBlob: floorBuilt.blob,
          fits: false,
          blurRisk: true,
          mediaCount: mediaItems.length,
          reason:
            "Reaching your exact target in this Word (.docx) file requires lowering embedded photo resolution below the zero-blur threshold."
        };
      }

      // Forced mode (user confirmed blur warning)
      let forcedBuilt = floorBuilt;
      for (const [q, dim] of [
        [0.52, 1450],
        [0.4, 1100],
        [0.32, 850]
      ]) {
        const forcedPass = await encodeMediaSet(mediaItems, q, dim, cacheMap);
        forcedBuilt = await packAndBuild(forcedPass.encodedList);
        if (forcedBuilt.blob.size <= targetBytes) break;
      }

      return {
        blob: forcedBuilt.blob,
        fits: forcedBuilt.blob.size <= targetBytes * 1.02,
        blurRisk: false,
        mediaCount: mediaItems.length,
        method: `DOCX Forced Media (${mediaItems.length} IMGs)`
      };
    } finally {
      mediaItems.forEach((m) => releaseDrawable(m.drawable));
    }
  }

  async function convertDocxToPdfBuffer(arrayBuffer) {
    if (!window.mammoth || !window.jspdf) {
      throw new Error("Word conversion library is still loading. Please try again.");
    }
    const result = await mammoth.extractRawText({ arrayBuffer });
    const rawText = (result.value || "").trim() || "(Empty Word Document)";
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: "pt", format: "a4", compress: true });
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const margin = 44;
    const maxLineWidth = pageWidth - margin * 2;
    const lineHeight = 15;

    doc.setFont("helvetica", "normal");
    doc.setFontSize(10.5);

    let cursorY = margin;
    for (const para of rawText.split(/\r?\n/)) {
      if (!para.trim()) {
        cursorY += lineHeight * 0.65;
        if (cursorY > pageHeight - margin) {
          doc.addPage();
          cursorY = margin;
        }
        continue;
      }
      for (const line of doc.splitTextToSize(para, maxLineWidth)) {
        if (cursorY > pageHeight - margin) {
          doc.addPage();
          cursorY = margin;
        }
        doc.text(line, margin, cursorY);
        cursorY += lineHeight;
      }
    }
    return doc.output("arraybuffer");
  }

  /* ---------------------------------------------------------------------
     6. PDF Page Range Extractor & Raw Image Decoder
     --------------------------------------------------------------------- */

  function parsePageRanges(rangeStr, totalPages) {
    if (!rangeStr || !rangeStr.trim()) return null;
    const indices = new Set();
    for (const rawPart of rangeStr.split(",")) {
      const part = rawPart.trim();
      if (!part) continue;
      if (part.includes("-")) {
        const [aStr, bStr] = part.split("-");
        const start = Math.max(1, parseInt(aStr, 10));
        const end = Math.min(totalPages, parseInt(bStr, 10));
        if (Number.isFinite(start) && Number.isFinite(end) && start <= end) {
          for (let p = start; p <= end; p++) indices.add(p - 1);
        }
      } else {
        const single = parseInt(part, 10);
        if (Number.isFinite(single) && single >= 1 && single <= totalPages) {
          indices.add(single - 1);
        }
      }
    }
    const sorted = [...indices].sort((a, b) => a - b);
    return sorted.length ? sorted : null;
  }

  async function extractPdfPageRange(arrayBuffer, rangeStr) {
    if (!window.PDFLib || !rangeStr || !rangeStr.trim()) return null;
    const { PDFDocument } = PDFLib;
    const srcDoc = await PDFDocument.load(arrayBuffer, { ignoreEncryption: true });
    const totalPages = srcDoc.getPageCount();
    const pickedIndices = parsePageRanges(rangeStr, totalPages);
    if (!pickedIndices || pickedIndices.length === totalPages) return null;

    const trimmedDoc = await PDFDocument.create();
    const copied = await trimmedDoc.copyPages(srcDoc, pickedIndices);
    copied.forEach((p) => trimmedDoc.addPage(p));
    const bytes = await trimmedDoc.save({ useObjectStreams: true, objectsPerTick: 2500 });
    return {
      buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      keptCount: pickedIndices.length,
      totalPages
    };
  }

  function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  function unfilterPngPredictor(raw, width, height, bpp) {
    const rowLen = width * bpp;
    if (raw.length !== height * (rowLen + 1)) return null;
    const out = new Uint8Array(height * rowLen);

    for (let y = 0; y < height; y++) {
      const inOff = y * (rowLen + 1);
      const outOff = y * rowLen;
      const filter = raw[inOff];
      if (filter > 4) return null;

      for (let x = 0; x < rowLen; x++) {
        const val = raw[inOff + 1 + x];
        const left = x >= bpp ? out[outOff + x - bpp] : 0;
        const up = y > 0 ? out[outOff - rowLen + x] : 0;
        const upLeft = y > 0 && x >= bpp ? out[outOff - rowLen + x - bpp] : 0;

        let recon;
        if (filter === 0) recon = val;
        else if (filter === 1) recon = (val + left) & 0xff;
        else if (filter === 2) recon = (val + up) & 0xff;
        else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
        else recon = (val + paethPredictor(left, up, upLeft)) & 0xff;

        out[outOff + x] = recon;
      }
    }
    return out;
  }

  function decodeRawPdfImageToCanvas(rawBytes, width, height, colorSpaceName, bitsPerComponent) {
    if (!width || !height || (bitsPerComponent && bitsPerComponent !== 8)) return null;
    const pixelCount = width * height;
    let pixels = rawBytes;
    let channels = 0;

    if (rawBytes.length === pixelCount * 3) channels = 3;
    else if (rawBytes.length === pixelCount) channels = 1;
    else if (rawBytes.length === height * (width * 3 + 1)) {
      pixels = unfilterPngPredictor(rawBytes, width, height, 3);
      channels = 3;
    } else if (rawBytes.length === height * (width + 1)) {
      pixels = unfilterPngPredictor(rawBytes, width, height, 1);
      channels = 1;
    }

    if (!pixels || !channels) return null;
    if (colorSpaceName.includes("CMYK") || colorSpaceName.includes("Indexed")) return null;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    const imgData = ctx.createImageData(width, height);
    const out = imgData.data;

    if (channels === 3) {
      for (let i = 0, j = 0; i < pixelCount; i++, j += 3) {
        const o = i * 4;
        out[o] = pixels[j];
        out[o + 1] = pixels[j + 1];
        out[o + 2] = pixels[j + 2];
        out[o + 3] = 255;
      }
    } else {
      for (let i = 0; i < pixelCount; i++) {
        const o = i * 4;
        const g = pixels[i];
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
        out[o + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

  /* ---------------------------------------------------------------------
     7. Fast Scalable Vector-Preserving PDF Optimizer
     --------------------------------------------------------------------- */

  function collectPdfStreams(doc) {
    const { PDFName, PDFRawStream } = PDFLib;
    const nonImageStreams = [];
    const eligibleImages = [];

    for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream) || !obj.contents) continue;
      const dict = obj.dict;
      const subtype = dict.get(PDFName.of("Subtype"));

      if (subtype !== PDFName.of("Image")) {
        const filter = dict.get(PDFName.of("Filter"));
        if (!filter && obj.contents.length > 512) {
          nonImageStreams.push({ ref, obj, dict, origLen: obj.contents.length });
        }
        continue;
      }

      const isImageMask = dict.get(PDFName.of("ImageMask"));
      if (isImageMask && isImageMask.toString() === "true") continue;

      const csObj = dict.get(PDFName.of("ColorSpace"));
      const csStr = csObj ? csObj.toString() : "";
      if (csStr.includes("DeviceCMYK") || csStr.includes("Indexed") || csStr.includes("Separation")) {
        continue;
      }

      const filter = dict.get(PDFName.of("Filter"));
      const filterStr = filter ? filter.toString() : "";
      const isJpeg = filterStr.includes("DCTDecode");
      const isFlate = filterStr.includes("FlateDecode") && !filterStr.includes("JPX");

      if ((isJpeg || isFlate) && obj.contents.length > 8192) {
        eligibleImages.push({
          id: eligibleImages.length,
          ref,
          obj,
          dict,
          isJpeg,
          csStr,
          hasSMask: Boolean(dict.get(PDFName.of("SMask"))),
          origLen: obj.contents.length
        });
      }
    }

    nonImageStreams.sort((a, b) => b.origLen - a.origLen);
    eligibleImages.sort((a, b) => b.origLen - a.origLen);
    return { nonImageStreams, eligibleImages };
  }

  async function deflatePdfTextStreams(doc, nonImageStreams, needToSave) {
    const { PDFName, PDFRawStream } = PDFLib;
    const toDeflate = [];
    let candidateSum = 0;

    // Only deflate enough uncompressed streams to help reach target
    for (const s of nonImageStreams) {
      toDeflate.push(s);
      candidateSum += s.origLen;
      if (candidateSum >= needToSave * 1.4 && toDeflate.length >= 20) break;
    }

    let deflatedCount = 0;
    let streamSavedBytes = 0;

    await runInBatches(toDeflate, 6, async (s) => {
      const zBytes = await deflateZlib(s.obj.contents);
      if (zBytes && zBytes.length < s.origLen * 0.94) {
        const newDict = s.dict.clone(doc.context);
        newDict.set(PDFName.of("Filter"), PDFName.of("FlateDecode"));
        newDict.set(PDFName.of("Length"), doc.context.obj(zBytes.length));
        doc.context.assign(s.ref, PDFRawStream.of(newDict, zBytes));
        deflatedCount++;
        streamSavedBytes += s.origLen - zBytes.length;
      }
    });

    return { deflatedCount, streamSavedBytes };
  }

  async function decodePdfImages(eligibleImages, onProgress) {
    const { PDFName, decodePDFRawStream } = PDFLib;

    const decoded = await runInBatches(
      eligibleImages,
      BATCH_CONCURRENCY,
      async (item) => {
        try {
          let drawable = null;
          if (item.isJpeg) {
            drawable = await loadDrawableFromBlob(new Blob([item.obj.contents], { type: "image/jpeg" }));
          } else if (typeof decodePDFRawStream === "function") {
            const wObj = item.dict.get(PDFName.of("Width"));
            const hObj = item.dict.get(PDFName.of("Height"));
            const bpcObj = item.dict.get(PDFName.of("BitsPerComponent"));
            const width = wObj ? Number(wObj.toString()) : 0;
            const height = hObj ? Number(hObj.toString()) : 0;
            const bpc = bpcObj ? Number(bpcObj.toString()) : 8;
            const rawPixels = decodePDFRawStream(item.obj).decode();
            drawable = decodeRawPdfImageToCanvas(rawPixels, width, height, item.csStr, bpc);
          }
          return drawable ? { ...item, drawable } : null;
        } catch (_) {
          return null;
        }
      },
      (done, total) => {
        if (onProgress) onProgress(done, total, "Inspecting PDF media");
      }
    );

    return decoded.filter(Boolean);
  }

  function applyImageStreamsToDoc(doc, encodedList) {
    const { PDFName, PDFRawStream } = PDFLib;
    let replaced = 0;

    for (const entry of encodedList) {
      if (!entry || !entry.newBytes) continue;
      const { item, newBytes, w, h } = entry;
      const newDict = item.dict.clone(doc.context);
      newDict.set(PDFName.of("Width"), doc.context.obj(w));
      newDict.set(PDFName.of("Height"), doc.context.obj(h));
      newDict.set(PDFName.of("ColorSpace"), PDFName.of("DeviceRGB"));
      newDict.set(PDFName.of("BitsPerComponent"), doc.context.obj(8));
      newDict.set(PDFName.of("Filter"), PDFName.of("DCTDecode"));
      newDict.set(PDFName.of("Length"), doc.context.obj(newBytes.length));
      newDict.delete(PDFName.of("DecodeParms"));

      doc.context.assign(item.ref, PDFRawStream.of(newDict, newBytes));
      replaced++;
    }

    return replaced;
  }

  async function savePdfDocFast(doc, origByteLength, objectStreamsOverride = null) {
    // Object streams help text-heavy/small PDFs, but add heavy JS zlib overhead on 10+ MB media PDFs
    const useObjectStreams =
      objectStreamsOverride !== null ? objectStreamsOverride : origByteLength <= 6 * 1024 * 1024;
    const bytes = await doc.save({
      useObjectStreams,
      addDefaultPage: false,
      objectsPerTick: 2500
    });
    return new Blob([bytes], { type: "application/pdf" });
  }

  async function optimizePdfExact(arrayBuffer, targetBytes, allowBlur, onProgress) {
    if (!window.PDFLib) return null;
    const { PDFDocument } = PDFLib;
    const origByteLength = arrayBuffer.byteLength;

    let decodedImages = [];
    try {
      if (onProgress) onProgress(1, 5, "Scanning PDF structure");
      let doc = await PDFDocument.load(arrayBuffer, {
        ignoreEncryption: true,
        updateMetadata: false
      });

      const { nonImageStreams, eligibleImages } = collectPdfStreams(doc);
      const needToSave = Math.max(0, origByteLength - targetBytes);
      const { deflatedCount, streamSavedBytes } = await deflatePdfTextStreams(
        doc,
        nonImageStreams,
        needToSave
      );

      // Skip expensive lossless PDF save on large media-heavy PDFs unless lossless alone might reach target
      const shouldCheckLosslessFirst =
        eligibleImages.length === 0 ||
        streamSavedBytes >= needToSave * 0.85 ||
        origByteLength <= 5 * 1024 * 1024;

      if (shouldCheckLosslessFirst) {
        const losslessBlob = await savePdfDocFast(doc, origByteLength, eligibleImages.length === 0);
        if (losslessBlob.size <= targetBytes) {
          if (losslessBlob.size < targetBytes * 0.9 && eligibleImages.length > 0) {
            const lightBlob = await savePdfDocFast(doc, origByteLength, false);
            if (lightBlob.size <= targetBytes && lightBlob.size > losslessBlob.size) {
              return {
                blob: lightBlob,
                fits: true,
                blurRisk: false,
                needsRaster: false,
                method: "Lossless Exact (100% Original Quality)"
              };
            }
          }
          return {
            blob: losslessBlob,
            fits: true,
            blurRisk: false,
            needsRaster: false,
            method:
              deflatedCount > 0
                ? `Lossless Stream Deflate (${deflatedCount} streams)`
                : "Vector Sharp · Lossless Cleanup"
          };
        }
        if (eligibleImages.length === 0) {
          return {
            blob: losslessBlob,
            safeBlob: losslessBlob,
            fits: false,
            blurRisk: true,
            needsRaster: true,
            method: "Vector Sharp · Lossless Minimum",
            reason:
              "This PDF has no compressible embedded photos (it is mostly vector text, paths, or embedded fonts). Hitting your exact target requires Tier 3 page rasterization."
          };
        }
      }

      // Decode embedded images once in parallel batches
      decodedImages = await decodePdfImages(eligibleImages, onProgress);
      if (!decodedImages.length) {
        const fallbackBlob = await savePdfDocFast(doc, origByteLength, true);
        return {
          blob: fallbackBlob,
          safeBlob: fallbackBlob,
          fits: false,
          blurRisk: true,
          needsRaster: true,
          method: "Vector Sharp · Lossless Minimum",
          reason:
            "This PDF has no compressible embedded photos. Hitting your exact target requires Tier 3 page rasterization."
        };
      }

      const origEligibleTotal = decodedImages.reduce((s, d) => s + d.origLen, 0);
      const nonImageEstimate = Math.max(0, origByteLength - streamSavedBytes - origEligibleTotal);
      const imageBudget = targetBytes - nonImageEstimate;
      const cacheMap = new Map();

      // Step 2: Sample-based calibration (avoids encoding 100+ images 5 times!)
      const plan = await calibrateQualityWithSample(
        decodedImages,
        imageBudget,
        origEligibleTotal,
        cacheMap,
        onProgress
      );

      // Selective mode for gentle reductions (e.g. 10% or 25% off)
      if (plan.mode === "selective" && imageBudget > 0) {
        const selectiveList = [];
        let runningTotal = origEligibleTotal;

        for (let start = 0; start < decodedImages.length && runningTotal > imageBudget * 0.98; start += BATCH_CONCURRENCY) {
          const chunk = decodedImages.slice(start, start + BATCH_CONCURRENCY);
          const encodedChunk = await Promise.all(
            chunk.map(async (d) => {
              const enc = await encodeCanvas(d.drawable, 1.0, 0.95, "image/jpeg", false);
              const newBytes = new Uint8Array(await enc.blob.arrayBuffer());
              return { d, enc, newBytes };
            })
          );
          for (const { d, enc, newBytes } of encodedChunk) {
            if (runningTotal <= imageBudget * 0.98) break;
            if (newBytes.length < d.origLen * 0.96) {
              selectiveList.push({ item: d, newBytes, w: enc.w, h: enc.h });
              runningTotal -= d.origLen - newBytes.length;
            }
          }
          if (onProgress) onProgress(Math.min(start + BATCH_CONCURRENCY, decodedImages.length), decodedImages.length, "Selective optimization");
        }

        const replaced = applyImageStreamsToDoc(doc, selectiveList);
        const selectiveBlob = await savePdfDocFast(doc, origByteLength, false);
        if (selectiveBlob.size <= targetBytes) {
          return {
            blob: selectiveBlob,
            fits: true,
            blurRisk: false,
            needsRaster: false,
            method: `Exact Target · ${replaced}/${decodedImages.length} Media`
          };
        }
      }

      // Single full pass at the calibrated quality
      const mainPass = await encodeMediaSet(
        decodedImages,
        plan.quality,
        null,
        cacheMap,
        onProgress,
        `Optimizing PDF media (${Math.round(plan.quality * 100)}% Q)`
      );

      let replaced = applyImageStreamsToDoc(doc, mainPass.encodedList);
      if (onProgress) onProgress(4, 5, "Saving optimized PDF");
      let finalBlob = await savePdfDocFast(doc, origByteLength, false);
      let usedQ = plan.quality;

      // Minor overhead retry: if close to target and above floor, tighten top 40% largest images once
      if (finalBlob.size > targetBytes && usedQ > ZERO_BLUR_MIN_QUALITY + 0.02) {
        const retryQ = clamp(usedQ - 0.08, ZERO_BLUR_MIN_QUALITY, 0.9);
        const topCount = finalBlob.size <= targetBytes * 1.08
          ? Math.max(1, Math.ceil(decodedImages.length * 0.4))
          : decodedImages.length;
        const retryPass = await encodeMediaSet(
          decodedImages.slice(0, topCount),
          retryQ,
          null,
          cacheMap,
          onProgress,
          "Fine-tuning exact size"
        );
        applyImageStreamsToDoc(doc, retryPass.encodedList);
        const retryBlob = await savePdfDocFast(doc, origByteLength, false);
        if (retryBlob.size < finalBlob.size) {
          finalBlob = retryBlob;
          usedQ = retryQ;
        }
      }

      if (finalBlob.size <= targetBytes) {
        return {
          blob: finalBlob,
          fits: true,
          blurRisk: false,
          needsRaster: false,
          method: `Vector-Sharp · ${replaced} Media (${Math.round(usedQ * 100)}% Q)`
        };
      }

      // Zero-Blur Floor couldn't reach targetBytes
      if (!allowBlur) {
        return {
          blob: finalBlob,
          safeBlob: finalBlob,
          fits: false,
          blurRisk: true,
          needsRaster: finalBlob.size > targetBytes * 1.15,
          method: `Vector-Sharp Safe Min (${replaced} Media)`,
          reason:
            "Embedded images are already at the minimum zero-blur quality (68%) at full resolution. Reducing further requires lowering image resolution or rasterizing pages."
        };
      }

      // Forced mode (User confirmed blur warning): pick best [q, maxDim] via sample first
      const forcedTiers = [
        [0.54, 1500],
        [0.42, 1150],
        [0.34, 900]
      ];
      const sample = pickCalibrationSample(decodedImages, 8);
      const sampleOrig = sample.reduce((s, d) => s + d.origLen, 0);
      const neededRatio = imageBudget / Math.max(1, origEligibleTotal);
      let chosenTier = forcedTiers[forcedTiers.length - 1];

      for (const tier of forcedTiers) {
        const sPass = await encodeMediaSet(sample, tier[0], tier[1], cacheMap);
        if (sPass.totalBytes / Math.max(1, sampleOrig) <= neededRatio * 0.98) {
          chosenTier = tier;
          break;
        }
      }

      const forcedPass = await encodeMediaSet(
        decodedImages,
        chosenTier[0],
        chosenTier[1],
        cacheMap,
        onProgress,
        "Applying forced media pass"
      );
      replaced = applyImageStreamsToDoc(doc, forcedPass.encodedList);
      const forcedBlob = await savePdfDocFast(doc, origByteLength, false);

      return {
        blob: forcedBlob,
        fits: forcedBlob.size <= targetBytes,
        blurRisk: false,
        needsRaster: forcedBlob.size > targetBytes,
        method: `Vector-Text · Forced Media (${Math.round(chosenTier[0] * 100)}% Q)`
      };
    } catch (err) {
      console.warn("PDF Smart Exact Optimizer failed:", err);
      return null;
    } finally {
      decodedImages.forEach((d) => releaseDrawable(d.drawable));
    }
  }

  /* ---------------------------------------------------------------------
     8. Tier 3 Visual Page Solver & Multi-Image PDF Merge
     --------------------------------------------------------------------- */

  async function deepVisualPdfCompress(canvases, pageSizes, targetBytes, originalBytes, onPageDone) {
    if (!canvases || !canvases.length) return { blob: null, quality: 1, scale: 1 };

    const encodePages = async (list, scale, quality, passLabel) => {
      const parts = [];
      for (let i = 0; i < list.length; i++) {
        parts.push(await encodeCanvas(list[i], scale, quality, "image/jpeg", false));
        if (onPageDone && (i % 3 === 0 || i === list.length - 1)) {
          onPageDone(i + 1, list.length, passLabel);
          await yieldToMain();
        }
      }
      return parts;
    };

    const ratio = Math.min(1, targetBytes / Math.max(1, originalBytes));
    let quality = ratio >= 0.6 ? 0.78 : ratio >= 0.4 ? 0.62 : 0.48;
    let scale = ratio >= 0.6 ? 0.94 : ratio >= 0.4 ? 0.84 : 0.72;

    // Calibrate on up to 4 sample pages first when PDF has many pages
    if (canvases.length > 6) {
      const sampleIdx = [0, Math.floor(canvases.length / 3), Math.floor((2 * canvases.length) / 3), canvases.length - 1];
      const sampleCanvases = sampleIdx.map((i) => canvases[i]);
      const perPageBudget = (targetBytes / canvases.length) * sampleCanvases.length;

      for (let attempt = 1; attempt <= 2; attempt++) {
        const sParts = await encodePages(sampleCanvases, scale, quality, `Calibrate ${attempt}`);
        const sBytes = sParts.reduce((s, p) => s + p.blob.size, 0);
        if (sBytes <= perPageBudget * 0.96) break;
        const overshoot = sBytes / Math.max(1, perPageBudget);
        const factor = clamp(1 / Math.sqrt(overshoot), 0.58, 0.86);
        quality = Math.max(0.32, quality * factor);
        scale = Math.max(0.45, scale * factor);
      }
    }

    const parts = await encodePages(canvases, scale, quality, 1);
    const bestBlob = await buildPdfBlob(parts, pageSizes);
    return { blob: bestBlob, quality, scale };
  }

  async function mergeImagesToPdfBlob(bitmaps, targetBytes, totalOriginalBytes, allowBlur, onProgress) {
    async function buildAt(scale, quality, passNum) {
      const parts = await runInBatches(
        bitmaps,
        BATCH_CONCURRENCY,
        (bmp) => encodeCanvas(bmp, scale, quality, "image/jpeg", false),
        (done, total) => onProgress && onProgress(done, total, passNum)
      );
      const pageSizes = parts.map((p) => [String(p.w), String(p.h)]);
      return buildPdfBlob(parts, pageSizes);
    }

    const floorBlob = await buildAt(1.0, ZERO_BLUR_MIN_QUALITY, 1);
    if (floorBlob.size <= targetBytes) {
      let low = ZERO_BLUR_MIN_QUALITY;
      let high = 0.94;
      let bestBlob = floorBlob;
      let bestQ = ZERO_BLUR_MIN_QUALITY;

      for (let step = 0; step < 3; step++) {
        const mid = (low + high) / 2;
        const cand = await buildAt(1.0, mid, step + 2);
        if (cand.size <= targetBytes) {
          bestBlob = cand;
          bestQ = mid;
          low = mid;
        } else {
          high = mid;
        }
        if (high - low < 0.03) break;
      }
      return { blob: bestBlob, quality: bestQ, scale: 1.0, fits: true, blurRisk: false };
    }

    if (!allowBlur) {
      return {
        blob: floorBlob,
        safeBlob: floorBlob,
        quality: ZERO_BLUR_MIN_QUALITY,
        scale: 1.0,
        fits: false,
        blurRisk: true
      };
    }

    let bestBlob = floorBlob;
    let q = 0.54;
    let s = 0.85;
    for (let pass = 2; pass <= 4 && bestBlob.size > targetBytes; pass++) {
      bestBlob = await buildAt(s, q, pass);
      const overshoot = bestBlob.size / Math.max(1, targetBytes);
      const factor = clamp(1 / Math.sqrt(overshoot), 0.62, 0.86);
      q = Math.max(0.32, q * factor);
      s = Math.max(0.42, s * factor);
    }

    return {
      blob: bestBlob,
      quality: q,
      scale: s,
      fits: bestBlob.size <= targetBytes * 1.02,
      blurRisk: false
    };
  }

  async function buildPdfBlob(parts, pageSizes) {
    const encoder = new TextEncoder();
    const chunks = [];
    const offsets = [];
    let byteLen = 0;

    const push = (data) => {
      const u8 = typeof data === "string" ? encoder.encode(data) : data;
      chunks.push(u8);
      byteLen += u8.length;
    };

    const addObj = (id, writeBody) => {
      offsets[id] = byteLen;
      push(`${id} 0 obj\n`);
      writeBody();
      push("\nendobj\n");
    };

    const count = parts.length;
    push("%PDF-1.4\n");
    addObj(1, () => push("<< /Type /Catalog /Pages 2 0 R >>"));
    addObj(2, () => {
      const kids = parts.map((_, idx) => `${3 + idx * 3} 0 R`).join(" ");
      push(`<< /Type /Pages /Kids [${kids}] /Count ${count} >>`);
    });

    for (let i = 0; i < count; i++) {
      const part = parts[i];
      const [wPt, hPt] = pageSizes[i];
      const jpgBytes = new Uint8Array(await part.blob.arrayBuffer());
      const streamCmd = `q ${wPt} 0 0 ${hPt} 0 0 cm /Im0 Do Q`;

      addObj(3 + i * 3, () =>
        push(
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] ` +
            `/Resources << /XObject << /Im0 ${5 + i * 3} 0 R >> >> ` +
            `/Contents ${4 + i * 3} 0 R >>`
        )
      );
      addObj(4 + i * 3, () =>
        push(`<< /Length ${streamCmd.length} >>\nstream\n${streamCmd}\nendstream`)
      );
      addObj(5 + i * 3, () => {
        push(
          `<< /Type /XObject /Subtype /Image /Width ${part.w} /Height ${part.h} ` +
            `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpgBytes.length} >>\nstream\n`
        );
        push(jpgBytes);
        push("\nendstream");
      });
      if (i % 15 === 14) await yieldToMain();
    }

    const xrefPos = byteLen;
    const totalObjs = 3 * count + 3;
    let xref = `xref\n0 ${totalObjs}\n0000000000 65535 f \n`;
    for (let id = 1; id <= totalObjs - 1; id++) {
      xref += `${String(offsets[id] || 0).padStart(10, "0")} 00000 n \n`;
    }
    push(`${xref}trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);

    return new Blob(chunks, { type: "application/pdf" });
  }

  return {
    extractPdfPageRange,
    convertDocxToPdfBuffer,
    optimizeDocxExact,
    optimizePdfExact,
    deepVisualPdfCompress,
    optimizeImageExact,
    mergeImagesToPdfBlob,
    buildZipBlob
  };
})();
