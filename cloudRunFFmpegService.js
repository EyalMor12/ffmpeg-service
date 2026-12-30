/* eslint-disable no-undef */
// This file is meant to run INSIDE the Railway/Cloud Run container (not in Base44/Deno Deploy)
// Deploy this as a standalone Node.js service on Railway/Cloud Run with FFmpeg installed
// COPY THIS ENTIRE FILE CONTENT TO YOUR GITHUB REPO

const express = require('express');
const { spawn } = require('child_process');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { Storage } = require('@google-cloud/storage');

const app = express();
app.use(express.json());

console.log('=== SERVICE STARTUP ===');
console.log('GCP_CREDS_BASE64:', process.env.GCP_CREDS_BASE64 ? 'SET ✓' : 'NOT SET ✗');
console.log('GCP_PROJECT_ID:', process.env.GCP_PROJECT_ID || 'NOT SET ✗');
console.log('GCS_BUCKET_NAME:', process.env.GCS_BUCKET_NAME || 'NOT SET ✗');

let storage;

if (process.env.GCP_CREDS_BASE64) {
  console.log('Initializing Storage with inline credentials from GCP_CREDS_BASE64...');
  const credJson = Buffer.from(process.env.GCP_CREDS_BASE64, 'base64').toString('utf-8');
  const credentials = JSON.parse(credJson);
  storage = new Storage({
    projectId: process.env.GCP_PROJECT_ID,
    credentials: credentials
  });
  console.log('Google Cloud Storage client initialized successfully.');
} else {
  console.warn('GCP_CREDS_BASE64 is not set. Falling back to default credentials.');
  storage = new Storage({
    projectId: process.env.GCP_PROJECT_ID
  });
}

// Send callback to Base44 with retry (3 attempts) — ensures a final status always arrives.
// Works for both success and failure payloads. Prevents stuck playlists on transient errors.
async function sendCallbackWithRetry(callbackUrl, payload, label) {
  if (!callbackUrl) return;
  const delays = [0, 2000, 5000]; // immediate, then 2s, then 5s
  for (let attempt = 0; attempt < delays.length; attempt++) {
    try {
      await axios.post(callbackUrl, { isCallback: true, ...payload });
      console.log(`[${label}] Callback notified (attempt ${attempt + 1})`);
      return;
    } catch (e) {
      console.error(`[${label}] Callback attempt ${attempt + 1} failed:`, e.message);
      if (attempt < delays.length - 1) {
        await new Promise(r => setTimeout(r, delays[attempt + 1]));
      }
    }
  }
  console.error(`[${label}] All callback attempts exhausted`);
}

// Delete a GCS file by its public URL
async function deleteGcsFileByUrl(bucket, publicUrl) {
  try {
    const match = publicUrl && publicUrl.match(/https:\/\/storage\.googleapis\.com\/[^/]+\/(.+)/);
    if (!match) return;
    await bucket.file(match[1]).delete();
    console.log(`Deleted old GCS file: ${match[1]}`);
  } catch (e) {
    console.warn(`Could not delete old GCS file: ${e.message}`);
  }
}

app.post('/merge-video', async (req, res) => {
  const { videoUrl, audioUrl, playlistId, bucketName, callbackUrl, oldVideoUrl, subtitlesUrl, freezeSegments } = req.body;

  if (!videoUrl || !audioUrl || !playlistId || !bucketName) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }

  // ---- FREEZE BRANCH: separate path when freeze segments exist ----
  if (freezeSegments && freezeSegments.length > 0) {
    console.log(`[merge-video] FREEZE BRANCH — ${freezeSegments.length} segment(s) for playlist ${playlistId}`);
    res.json({ success: true, status: 'processing', playlistId, mode: 'freeze' });

    setImmediate(() => processFreezeAudioWithVideo({
      videoUrl, audioUrl, subtitlesUrl, freezeSegments,
      playlistId, bucketName, callbackUrl, oldVideoUrl
    }).catch(err => console.error('[FREEZE] processFreezeAudioWithVideo failed:', err)));

    return;
  }
  // ---- END FREEZE BRANCH ----

  // Respond immediately so Railway doesn't timeout the HTTP request
  res.json({ success: true, status: 'processing', playlistId });

  // Run the actual merge in the background
  const tempDir = '/tmp';
  const videoPath = path.join(tempDir, `video_${playlistId}.mp4`);
  const audioPath = path.join(tempDir, `audio_${playlistId}.m4a`);
  const subtitlesPath = path.join(tempDir, `subtitles_${playlistId}.srt`);
  const outputPath = path.join(tempDir, `merged_${playlistId}.mp4`);

  try {
    const tStart = Date.now();
    console.log(`[DIAG] Starting merge for playlist ${playlistId} at ${new Date(tStart).toISOString()}`);
    console.log(`[DIAG] videoUrl=${videoUrl}`);
    console.log(`[DIAG] audioUrl=${audioUrl}`);
    console.log(`[DIAG] subtitlesUrl=${subtitlesUrl || '(none)'}`);

    // Download video and audio (and subtitles if provided)
    console.log('[DIAG] Phase 1: requesting headers (axios.get)...');
    const tHeadersStart = Date.now();
    const downloads = [
      axios.get(videoUrl, { responseType: 'stream' }),
      axios.get(audioUrl, { responseType: 'stream' })
    ];
    if (subtitlesUrl) {
      downloads.push(axios.get(subtitlesUrl, { responseType: 'stream' }));
    }
    const [videoRes, audioRes, subtitlesRes] = await Promise.all(downloads);
    console.log(`[DIAG] Phase 1 DONE: headers received in ${Date.now() - tHeadersStart}ms`);
    console.log(`[DIAG]   video headers: content-length=${videoRes.headers['content-length'] || '?'}`);
    console.log(`[DIAG]   audio headers: content-length=${audioRes.headers['content-length'] || '?'}`);

    console.log('[DIAG] Phase 2: piping video body to disk...');
    const tVideoBody = Date.now();
    await new Promise((resolve, reject) => {
      videoRes.data.pipe(fs.createWriteStream(videoPath))
        .on('finish', () => { console.log(`[DIAG] Phase 2 DONE: video body saved in ${Date.now() - tVideoBody}ms, size=${fs.statSync(videoPath).size} bytes`); resolve(); })
        .on('error', reject);
    });

    console.log('[DIAG] Phase 3: piping audio body to disk...');
    const tAudioBody = Date.now();
    await new Promise((resolve, reject) => {
      audioRes.data.pipe(fs.createWriteStream(audioPath))
        .on('finish', () => { console.log(`[DIAG] Phase 3 DONE: audio body saved in ${Date.now() - tAudioBody}ms, size=${fs.statSync(audioPath).size} bytes`); resolve(); })
        .on('error', reject);
    });

    if (subtitlesRes) {
      console.log('[DIAG] Phase 4: piping subtitles body to disk...');
      const tSubBody = Date.now();
      await new Promise((resolve, reject) => {
        subtitlesRes.data.pipe(fs.createWriteStream(subtitlesPath))
          .on('finish', () => { console.log(`[DIAG] Phase 4 DONE: subtitles body saved in ${Date.now() - tSubBody}ms, size=${fs.statSync(subtitlesPath).size} bytes`); resolve(); })
          .on('error', reject);
      });
      console.log('Subtitles downloaded:', subtitlesPath);

      // Add RLM (Right-to-Left Mark) to each subtitle text line for proper Hebrew RTL in libass
      const RLM = '\u200F';
      const srtRaw = fs.readFileSync(subtitlesPath, 'utf-8');
      const srtFixed = srtRaw.replace(/^(.+)$/gm, (line) => {
        if (line.trim() === '') return line;
        if (/^\d+$/.test(line.trim())) return line; // index number
        if (/^\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}$/.test(line.trim())) return line; // timestamp
        return RLM + line; // subtitle text → prepend RLM
      });
      fs.writeFileSync(subtitlesPath, srtFixed, 'utf-8');
      console.log('Subtitles RTL markers applied');
    }

    console.log(`[DIAG] All downloads complete in ${Date.now() - tStart}ms total. Starting FFmpeg merge...`);
    console.log('Files downloaded, starting FFmpeg merge...');

    // Subtitle style (matching Preview appearance)
    const subtitleStyle = subtitlesUrl
      ? `subtitles=${subtitlesPath}:force_style='FontName=DejaVu Sans,FontSize=18,PrimaryColour=&H00FFFFFF,Shadow=1,Outline=0,MarginV=40'`
      : null;

    await new Promise((resolve, reject) => {
      const ffmpegArgs = [
        '-i', videoPath,
        '-i', audioPath,
        '-filter_complex',
        '[0:a]volume=0.8[vid_a];[1:a]volume=1.5[rec_a];[vid_a][rec_a]amerge=inputs=2,pan=stereo|c0<c0+c2|c1<c1+c2[a_out]',
        '-map', '0:v',
        '-map', '[a_out]',
        ...(subtitleStyle ? ['-vf', subtitleStyle, '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-crf', '23'] : ['-c:v', 'copy']),
        '-c:a', 'aac',
        '-b:a', '192k',
        '-shortest',
        '-y',
        outputPath
      ];

      const ffmpeg = spawn('ffmpeg', ffmpegArgs);

      ffmpeg.stderr.on('data', (data) => {
        console.log(`FFmpeg: ${data}`);
      });

      ffmpeg.on('close', (code) => {
        if (code === 0) {
          console.log('FFmpeg merge completed successfully');
          resolve();
        } else {
          reject(new Error(`FFmpeg exited with code ${code}`));
        }
      });

      ffmpeg.on('error', reject);
    });

    // Upload merged video to GCS
    console.log('Uploading merged video to GCS...');
    const bucket = storage.bucket(bucketName);

    const timestamp = Date.now();
    const gcsFileName = `playlists/${playlistId}/merged_${timestamp}.mp4`;
    const file = bucket.file(gcsFileName);

    await file.save(fs.readFileSync(outputPath), {
      metadata: { contentType: 'video/mp4' }
    });

    const publicUrl = `https://storage.googleapis.com/${bucketName}/${gcsFileName}`;
    console.log('Upload complete:', publicUrl);

    // Delete old concat video ONLY after successful upload
    if (oldVideoUrl) await deleteGcsFileByUrl(bucket, oldVideoUrl);

    // Cleanup temp files
    [videoPath, audioPath, subtitlesPath, outputPath].forEach(p => {
      try { fs.unlinkSync(p); } catch (e) {}
    });

    // Notify callback (with retry)
    await sendCallbackWithRetry(callbackUrl, { playlistId, mergedVideoUrl: publicUrl, success: true }, 'merge-video');

  } catch (error) {
    console.error('Error during background processing:', error);

    [videoPath, audioPath, outputPath].forEach(p => {
      try { fs.unlinkSync(p); } catch (e) { }
    });

    // Notify callback of failure (with retry) — prevents stuck playlists
    await sendCallbackWithRetry(callbackUrl, { playlistId, success: false, error: error.message || String(error) }, 'merge-video-FAIL');
  }
});

// Helper: create a video slide from a pre-rendered PNG image URL
async function createSlideFromImage(imageUrl, outputPath, durationSecs, slideIndex) {
  const imagePath = outputPath.replace('.mp4', '.png');
  const imageRes = await axios.get(imageUrl, { responseType: 'arraybuffer' });
  fs.writeFileSync(imagePath, Buffer.from(imageRes.data));

  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-loop', '1',
      '-i', imagePath,
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=44100`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
      '-vf', 'scale=1920:1080,format=yuv420p',
      '-r', '30',
      '-c:a', 'aac', '-b:a', '128k',
      '-t', String(durationSecs),
      '-shortest',
      '-y', outputPath
    ]);
    ff.stderr.on('data', d => console.log(`[slide-${slideIndex}] FFmpeg: ${d}`));
    ff.on('close', code => {
      try { fs.unlinkSync(imagePath); } catch (e) {}
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg slide from image exited with code ${code}`));
    });
    ff.on('error', reject);
  });
}

// Create intro slide with sponsor video in bottom half (50/50 split)
async function createIntroWithSponsorVideo(introImageUrl, sponsorVideoUrl, outputPath, durationSecs) {
  const introImagePath = outputPath.replace('.mp4', '.png');
  const sponsorPath = outputPath.replace('.mp4', '_sponsor.mp4');

  // Download intro image (top half has text, bottom half is black)
  const introRes = await axios.get(introImageUrl, { responseType: 'arraybuffer' });
  fs.writeFileSync(introImagePath, Buffer.from(introRes.data));

  // Download sponsor video
  const sponsorRes = await axios.get(sponsorVideoUrl, { responseType: 'stream' });
  await new Promise((resolve, reject) => {
    sponsorRes.data.pipe(fs.createWriteStream(sponsorPath))
      .on('finish', resolve)
      .on('error', reject);
  });

  // Check if sponsor video has an audio stream
  const sponsorHasAudio = await hasAudioStream(sponsorPath);
  console.log(`[intro-sponsor] Sponsor has audio: ${sponsorHasAudio}`);

  return new Promise((resolve, reject) => {
    // Composite: top half = intro image (cropped to 1920x540), bottom half = sponsor video (scaled to 1920x540)
    // Audio: use sponsor's audio if present, otherwise silent track (anullsrc) so concat keeps audio consistent.
    // The sponsor clip plays ONCE. If it is shorter than the intro slide, tpad holds its last
    // frame (stop_mode=clone) instead of restarting it, and apad keeps the audio running so the
    // slide is never cut short. '-t' alone sets the exact slide length.
    const preOutputArgs = [
      '-filter_complex',
      `[0:v]crop=1920:540:0:0[top];[1:v]scale=1920:540:force_original_aspect_ratio=decrease,pad=1920:540:(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop_duration=${durationSecs}[bottom];[top][bottom]vstack=inputs=2,format=yuv420p[v]`,
      '-map', '[v]',
      '-t', String(durationSecs),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
      '-r', '30',
      '-c:a', 'aac', '-b:a', '128k',
      '-ar', '44100',
      '-ac', '2'
    ];

    let ffArgs;
    if (sponsorHasAudio) {
      // Use sponsor's own audio
      ffArgs = [
        '-loop', '1', '-i', introImagePath,
        '-i', sponsorPath,
        ...preOutputArgs,
        '-af', 'apad',
        '-map', '1:a',
        '-y', outputPath
      ];
    } else {
      // No audio in sponsor — use silent track so concat stays consistent
      ffArgs = [
        '-loop', '1', '-i', introImagePath,
        '-i', sponsorPath,
        '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
        ...preOutputArgs,
        '-map', '2:a',
        '-y', outputPath
      ];
    }

    const ff = spawn('ffmpeg', ffArgs);
    ff.stderr.on('data', d => console.log(`[intro-sponsor] FFmpeg: ${d}`));
    ff.on('close', code => {
      try { fs.unlinkSync(introImagePath); } catch (e) {}
      try { fs.unlinkSync(sponsorPath); } catch (e) {}
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg intro+sponsor exited with code ${code}`));
    });
    ff.on('error', reject);
  });
}

// Fallback: blank black slide (no image provided)
async function createBlankSlide(outputPath, durationSecs, slideIndex) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-f', 'lavfi', '-i', `color=c=black:size=1920x1080:rate=30`,
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=44100`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
      '-vf', 'format=yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      '-t', String(durationSecs),
      '-shortest',
      '-y', outputPath
    ]);
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`Blank slide ${slideIndex} failed: ${code}`)));
    ff.on('error', reject);
  });
}

// Get clip duration using ffprobe (metadata only, no re-encoding)
function getClipDuration(filePath) {
  return new Promise((resolve, reject) => {
    const ffprobe = spawn('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      filePath
    ]);
    let output = '';
    ffprobe.stdout.on('data', d => output += d);
    ffprobe.on('close', code => {
      if (code === 0) {
        try {
          const info = JSON.parse(output);
          resolve(parseFloat(info.format.duration));
        } catch (e) { reject(e); }
      } else reject(new Error(`ffprobe failed with code ${code}`));
    });
    ffprobe.on('error', reject);
  });
}

// Check if a file has an audio stream using ffprobe
function hasAudioStream(filePath) {
  return new Promise((resolve) => {
    const ffprobe = spawn('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      '-select_streams', 'a',
      filePath
    ]);
    let output = '';
    ffprobe.stdout.on('data', d => output += d);
    ffprobe.on('close', code => {
      if (code === 0) {
        try {
          const info = JSON.parse(output);
          resolve(info.streams && info.streams.length > 0);
        } catch (e) { resolve(false); }
      } else resolve(false);
    });
    ffprobe.on('error', () => resolve(false));
  });
}

// Concatenate multiple clips into a single video, with intro and separators
app.post('/concat-clips', async (req, res) => {
  const { clipUrls, clipDurations, playlistId, playlistName, bucketName, callbackUrl, slideDuration, introDuration, slideImageUrls, sponsorVideoUrl, oldVideoUrl } = req.body;

  if (!clipUrls || !clipUrls.length || !playlistId || !bucketName) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }

  const slideSeconds = slideDuration !== undefined && slideDuration !== null ? parseInt(slideDuration, 10) : 2;

  // Respond immediately
  res.json({ success: true, status: 'processing', playlistId });

  const tempDir = '/tmp';
  const outputPath = path.join(tempDir, `concat_${playlistId}.mp4`);
  const clipPaths = [];

  try {
    console.log(`[concat-clips] Starting for playlist ${playlistId} with ${clipUrls.length} clips, slideSeconds=${slideSeconds}`);

    // Download all clips
    for (let i = 0; i < clipUrls.length; i++) {
      const clipPath = path.join(tempDir, `clip_${playlistId}_${i}.mp4`);
      console.log(`Downloading clip ${i + 1}/${clipUrls.length}...`);
      const clipRes = await axios.get(clipUrls[i], { responseType: 'stream' });
      await new Promise((resolve, reject) => {
        clipRes.data.pipe(fs.createWriteStream(clipPath))
          .on('finish', resolve)
          .on('error', reject);
      });
      clipPaths.push(clipPath);
    }

    // Re-encode all clips to uniform format (1920x1080, 30fps, aac) + 0.5s fadeout
    console.log('[concat-clips] Re-encoding clips with fadeout...');
    const reEncodedPaths = [];
    for (let i = 0; i < clipPaths.length; i++) {
      const reEncodedPath = path.join(tempDir, `reenc_${playlistId}_${i}.mp4`);
      const duration = clipDurations && clipDurations[i] ? parseFloat(clipDurations[i]) : null;
      const fadeDuration = 0.5;
      const fadeStart = duration && duration > fadeDuration ? duration - fadeDuration : null;

      const vf = fadeStart !== null
        ? `scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,fade=t=out:st=${fadeStart}:d=${fadeDuration}`
        : `scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2`;

      const ffArgs = [
        '-i', clipPaths[i],
        '-vf', vf,
        '-r', '30',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '23',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ar', '44100',
        '-ac', '2',
      ];

      if (fadeStart !== null) {
        ffArgs.push('-af', `afade=t=out:st=${fadeStart}:d=${fadeDuration}`);
      }

      ffArgs.push('-y', reEncodedPath);

      await new Promise((resolve, reject) => {
        const ff = spawn('ffmpeg', ffArgs);
        ff.stderr.on('data', d => console.log(`[reenc-${i}] ${d}`));
        ff.on('close', code => code === 0 ? resolve() : reject(new Error(`Re-encode clip ${i} failed`)));
        ff.on('error', reject);
      });
      reEncodedPaths.push(reEncodedPath);
    }

    // Create slides from pre-rendered PNGs (slideImageUrls[0] = intro, [1..n] = separators)
    console.log('[concat-clips] Creating slides from pre-rendered images...');
    let introSlidePath = null;
    const separatorPaths = [];

    // ALWAYS create intro slide — duration comes from system settings (default 6 seconds)
    const parsedIntroDuration = parseInt(introDuration, 10);
    const introSlideSeconds = isNaN(parsedIntroDuration) || parsedIntroDuration < 1 ? 6 : parsedIntroDuration;
    introSlidePath = path.join(tempDir, `slide_intro_${playlistId}.mp4`);
    if (sponsorVideoUrl && slideImageUrls && slideImageUrls[0]) {
      await createIntroWithSponsorVideo(slideImageUrls[0], sponsorVideoUrl, introSlidePath, introSlideSeconds);
    } else if (slideImageUrls && slideImageUrls[0]) {
      await createSlideFromImage(slideImageUrls[0], introSlidePath, introSlideSeconds, 'intro');
    } else {
      await createBlankSlide(introSlidePath, introSlideSeconds, 'intro');
    }

    // Only create separator slides if we have separator URLs (slideImageUrls[1] onwards)
    // slideImageUrls[0] = intro, slideImageUrls[1..n] = separators
    const hasSeparators = slideImageUrls && slideImageUrls.length > 1;
    if (hasSeparators && slideSeconds > 0) {
      for (let i = 0; i < clipUrls.length; i++) {
        const sepPath = path.join(tempDir, `slide_sep_${playlistId}_${i}.mp4`);
        const imgUrl = slideImageUrls[i + 1]; // slideImageUrls[1] = first separator
        if (imgUrl) {
          await createSlideFromImage(imgUrl, sepPath, slideSeconds, `sep_${i}`);
        } else {
          await createBlankSlide(sepPath, slideSeconds, `sep_${i}`);
        }
        separatorPaths.push(sepPath);
      }
      console.log('Intro + separator slides created, building concat list...');
    } else {
      console.log('[concat-clips] Intro slide created, skipping separators (no separator images or slideSeconds=0)...');
    }

    // Build ordered list: intro + (separator + clip) for each clip, or just clips if no slides
    const allSegments = [];
    if (introSlidePath) allSegments.push(introSlidePath);
    for (let i = 0; i < reEncodedPaths.length; i++) {
      if (separatorPaths[i]) allSegments.push(separatorPaths[i]);
      allSegments.push(reEncodedPaths[i]);
    }

    // Write concat list file
    const concatListPath = path.join(tempDir, `concat_list_${playlistId}.txt`);
    const concatContent = allSegments.map(p => `file '${p}'`).join('\n');
    fs.writeFileSync(concatListPath, concatContent);

    // Run FFmpeg to concatenate
    await new Promise((resolve, reject) => {
      const ffmpeg = spawn('ffmpeg', [
        '-f', 'concat',
        '-safe', '0',
        '-i', concatListPath,
        '-c', 'copy',
        '-y',
        outputPath
      ]);
      ffmpeg.stderr.on('data', (data) => console.log(`FFmpeg: ${data}`));
      ffmpeg.on('close', (code) => {
        if (code === 0) { console.log('[concat-clips] FFmpeg concat completed'); resolve(); }
        else reject(new Error(`FFmpeg exited with code ${code}`));
      });
      ffmpeg.on('error', reject);
    });

    // Upload to GCS
    console.log('[concat-clips] Uploading to GCS...');
    const bucket = storage.bucket(bucketName);

    const timestamp = Date.now();
    const gcsFileName = `playlists/${playlistId}/video_${timestamp}.mp4`;
    const file = bucket.file(gcsFileName);

    await file.save(fs.readFileSync(outputPath), {
      metadata: { contentType: 'video/mp4' }
    });

    const publicUrl = `https://storage.googleapis.com/${bucketName}/${gcsFileName}`;
    console.log('[concat-clips] Upload complete:', publicUrl);

    // Delete old GCS files ONLY after successful upload
    if (oldVideoUrl) await deleteGcsFileByUrl(bucket, oldVideoUrl);

    // Cleanup
    [...clipPaths, concatListPath, outputPath].forEach(p => {
      try { fs.unlinkSync(p); } catch (e) {}
    });

    // Notify callback (with retry)
    await sendCallbackWithRetry(callbackUrl, { playlistId, videoUrl: publicUrl, success: true }, 'concat-clips');

  } catch (error) {
    console.error('[concat-clips] Error:', error);
    clipPaths.forEach(p => { try { fs.unlinkSync(p); } catch (e) {} });
    try { fs.unlinkSync(outputPath); } catch (e) {}

    // Notify callback of failure (with retry) — prevents stuck playlists
    await sendCallbackWithRetry(callbackUrl, { playlistId, success: false, error: error.message || String(error) }, 'concat-clips-FAIL');
  }
});

// ============================================================
// FREEZE AUDIO WITH VIDEO — experimental branch
// Builds a new video where audio drives freeze/resume of video.
// Each freeze segment pauses the video at a specific frame while
// audio continues, then resumes. The output is a single MP4.
// ============================================================
async function processFreezeAudioWithVideo({ videoUrl, audioUrl, subtitlesUrl, freezeSegments, playlistId, bucketName, callbackUrl, oldVideoUrl }) {
  const tempDir = '/tmp';
  const videoPath = path.join(tempDir, `fvideo_${playlistId}.mp4`);
  const audioPath = path.join(tempDir, `faudio_${playlistId}.m4a`);
  const subtitlesPath = path.join(tempDir, `fsubtitles_${playlistId}.srt`);
  const outputPath = path.join(tempDir, `fmerged_${playlistId}.mp4`);
  const segListPath = path.join(tempDir, `fseglist_${playlistId}.txt`);
  const segPaths = [];

  try {
    console.log(`[FREEZE] Downloading video and audio for ${playlistId}...`);
    const [videoRes, audioRes] = await Promise.all([
      axios.get(videoUrl, { responseType: 'stream' }),
      axios.get(audioUrl, { responseType: 'stream' })
    ]);

    await new Promise((resolve, reject) => videoRes.data.pipe(fs.createWriteStream(videoPath)).on('finish', resolve).on('error', reject));
    await new Promise((resolve, reject) => audioRes.data.pipe(fs.createWriteStream(audioPath)).on('finish', resolve).on('error', reject));

    // Probe video duration
    const videoDuration = await getClipDuration(videoPath);
    console.log(`[FREEZE] Video duration: ${videoDuration}s, freeze segments:`, JSON.stringify(freezeSegments));

    // Build a timeline of (video_start, video_end, freeze_duration) segments.
    // Segments are sorted by videoTime ascending.
    const sorted = [...freezeSegments].sort((a, b) => a.videoTime - b.videoTime);

    // We'll produce a list of video segments: normal playback + frozen still images.
    // Strategy: re-encode the video in sections, inserting freeze stills where needed,
    // then concat everything and merge with the original audio track.

    let videoPos = 0; // current position in the source video
    let segIdx = 0;

    for (let i = 0; i < sorted.length; i++) {
      const seg = sorted[i];
      const freezeAt = seg.videoTime;
      const freezeDur = seg.audioDuration;
      const isSlowMo = seg.type === 'slowmo';
      const slowRate = isSlowMo ? Math.min(1, Math.max(0.5, seg.rate || 0.5)) : 0;
      // How much of the source video a slow-motion segment consumes (half at 0.5x)
      const slowSrcLen = isSlowMo ? freezeDur * slowRate : 0;

      // 1. Normal playback segment from videoPos → freezeAt
      if (freezeAt > videoPos + 0.05) {
        const normalPath = path.join(tempDir, `fseg_normal_${playlistId}_${segIdx}.mp4`);
        const duration = freezeAt - videoPos;
        await runFFmpeg([
          '-ss', String(videoPos),
          '-i', videoPath,
          '-t', String(duration),
          '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-crf', '23',
          '-c:a', 'aac', '-b:a', '128k',
          '-y', normalPath
        ], `normal-seg-${segIdx}`);
        segPaths.push(normalPath);
        segIdx++;
      }

      // 2a. Slow motion: re-encode the source range stretched to freezeDur seconds.
      // The video is slowed with setpts, the original audio is slowed with atempo
      // (pitch preserved) and lowered here so that after the global 0.8 gain applied
      // in the final mix it ends up at ~0.5, under the commentary.
      if (isSlowMo) {
        const slowPath = path.join(tempDir, `fseg_slow_${playlistId}_${segIdx}.mp4`);
        await runFFmpeg([
          '-ss', String(freezeAt),
          '-t', String(slowSrcLen), // input limit — the output is stretched by setpts
          '-i', videoPath,
          '-vf', `setpts=${(1 / slowRate).toFixed(4)}*PTS`,
          '-af', `atempo=${slowRate},volume=${(0.5 / 0.8).toFixed(3)}`,
          '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-crf', '23',
          '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
          '-y', slowPath
        ], `slowmo-seg-${segIdx}`);
        segPaths.push(slowPath);
        segIdx++;
        videoPos = freezeAt + slowSrcLen;
        continue;
      }

      // 2b. Frozen still: שלב א' — חילוץ frame יחיד כ-PNG
      const stillPngPath = path.join(tempDir, `fseg_still_${playlistId}_${segIdx}.png`);
      const stillPath = path.join(tempDir, `fseg_still_${playlistId}_${segIdx}.mp4`);
      await runFFmpeg([
        '-ss', String(freezeAt),
        '-i', videoPath,
        '-vframes', '1',
        '-y', stillPngPath
      ], `still-extract-${segIdx}`);
      // שלב ב' — לולאת ה-PNG לאורך freezeDur שניות עם שקט
      await runFFmpeg([
        '-loop', '1',
        '-i', stillPngPath,
        '-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=44100`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
        '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,format=yuv420p',
        '-c:a', 'aac', '-b:a', '128k',
        '-t', String(freezeDur),
        '-shortest',
        '-y', stillPath
      ], `still-loop-${segIdx}`);
      try { fs.unlinkSync(stillPngPath); } catch (e) {}
      segPaths.push(stillPath);
      segIdx++;

      videoPos = freezeAt; // after freeze, video resumes from the same point
    }

    // 3. Remaining video after last freeze
    if (videoPos < videoDuration - 0.05) {
      const tailPath = path.join(tempDir, `fseg_tail_${playlistId}_${segIdx}.mp4`);
      await runFFmpeg([
        '-ss', String(videoPos),
        '-i', videoPath,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k',
        '-y', tailPath
      ], `tail-seg-${segIdx}`);
      segPaths.push(tailPath);
    }

    // 4. Concat all segments into one silent video
    const concatContent = segPaths.map(p => `file '${p}'`).join('\n');
    fs.writeFileSync(segListPath, concatContent);
    const concatPath = path.join(tempDir, `fconcat_${playlistId}.mp4`);

    await runFFmpeg([
      '-f', 'concat', '-safe', '0',
      '-i', segListPath,
      '-c', 'copy',
      '-y', concatPath
    ], 'concat-freeze-segs');

    // 5. Optional: apply RTL subtitles
    if (subtitlesUrl) {
      const subtRes = await axios.get(subtitlesUrl, { responseType: 'text' });
      const RLM = '\u200F';
      const srtFixed = subtRes.data.replace(/^(.+)$/gm, (line) => {
        if (line.trim() === '' || /^\d+$/.test(line.trim()) || /^\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}$/.test(line.trim())) return line;
        return RLM + line;
      });
      fs.writeFileSync(subtitlesPath, srtFixed, 'utf-8');
    }

    // 6. Merge the rebuilt video with the original audio (mix original + recorded)
    const subtitleStyle = subtitlesUrl
      ? `subtitles=${subtitlesPath}:force_style='FontName=DejaVu Sans,FontSize=18,PrimaryColour=&H00FFFFFF,Shadow=1,Outline=0,MarginV=40'`
      : null;

    await runFFmpeg([
      '-i', concatPath,
      '-i', audioPath,
      '-filter_complex', '[0:a]volume=0.8[vid_a];[1:a]volume=1.5[rec_a];[vid_a][rec_a]amerge=inputs=2,pan=stereo|c0<c0+c2|c1<c1+c2[a_out]',
      '-map', '0:v',
      '-map', '[a_out]',
      ...(subtitleStyle ? ['-vf', subtitleStyle, '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-crf', '23'] : ['-c:v', 'copy']),
      '-c:a', 'aac', '-b:a', '192k',
      '-shortest',
      '-y', outputPath
    ], 'final-merge');

    // 7. Upload to GCS
    const bucket = storage.bucket(bucketName);
    const timestamp = Date.now();
    const gcsFileName = `playlists/${playlistId}/freeze_merged_${timestamp}.mp4`;
    const file = bucket.file(gcsFileName);
    await file.save(fs.readFileSync(outputPath), { metadata: { contentType: 'video/mp4' } });

    const publicUrl = `https://storage.googleapis.com/${bucketName}/${gcsFileName}`;
    console.log('[FREEZE] Upload complete:', publicUrl);

    if (oldVideoUrl) await deleteGcsFileByUrl(bucket, oldVideoUrl);

    // 8. Cleanup
    [...segPaths, segListPath, concatPath, videoPath, audioPath, outputPath].forEach(p => { try { fs.unlinkSync(p); } catch (e) {} });
    if (subtitlesUrl) { try { fs.unlinkSync(subtitlesPath); } catch (e) {} }

    // 9. Callback (with retry)
    await sendCallbackWithRetry(callbackUrl, { playlistId, mergedVideoUrl: publicUrl, success: true }, 'FREEZE');

  } catch (err) {
    console.error('[FREEZE] processFreezeAudioWithVideo error:', err);
    segPaths.forEach(p => { try { fs.unlinkSync(p); } catch (e) {} });
    [videoPath, audioPath, outputPath, segListPath].forEach(p => { try { fs.unlinkSync(p); } catch (e) {} });

    // Notify callback of failure (with retry) — prevents stuck playlists
    await sendCallbackWithRetry(callbackUrl, { playlistId, success: false, error: err.message || String(err) }, 'FREEZE-FAIL');
  }
}

// Helper: run ffmpeg with args, returns promise
function runFFmpeg(args, label) {
  return new Promise((resolve, reject) => {
    console.log(`[FREEZE][${label}] ffmpeg`, args.join(' '));
    const ff = spawn('ffmpeg', args);
    ff.stderr.on('data', d => console.log(`[FREEZE][${label}] ${d}`));
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg [${label}] exited with code ${code}`)));
    ff.on('error', reject);
  });
}

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`Cloud Run FFmpeg Service listening on port ${PORT}`);
});
