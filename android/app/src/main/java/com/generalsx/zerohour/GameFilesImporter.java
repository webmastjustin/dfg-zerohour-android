/*
**  DFG Zero Hour (Unofficial GPLv3 Community Fork)
**
**  This program is free software: you can redistribute it and/or modify
**  it under the terms of the GNU General Public License as published by
**  the Free Software Foundation, either version 3 of the License, or
**  (at your option) any later version.
*/

package com.generalsx.zerohour;

import android.content.Context;
import android.net.Uri;
import android.os.Environment;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Imports a user-supplied Zero Hour / Generals game-files .zip archive directly into
 * shared storage (/storage/emulated/0/DFG_ZeroHour) either from a local file picked on
 * the phone or from a direct HTTPS / Google Drive share link, then locates the extracted
 * game folder so the player can launch immediately without a separate zip extractor app.
 */
final class GameFilesImporter {
    private static final String DEFAULT_DEST_DIR = "DFG_ZeroHour";
    private static final int IO_BUFFER_SIZE = 128 * 1024;
    private static final int MAX_REDIRECTS = 10;

    private static final Pattern GDRIVE_FILE_D = Pattern.compile(
        "https?://drive\\.google\\.com/file/d/([a-zA-Z0-9_-]{10,})");
    private static final Pattern GDRIVE_ID_PARAM = Pattern.compile(
        "https?://drive\\.(?:usercontent\\.)?google\\.com/[^\\s]*[?&]id=([a-zA-Z0-9_-]{10,})");
    private static final Pattern HTML_ACTION = Pattern.compile(
        "action=\"([^\"]+)\"");
    private static final Pattern HTML_INPUT = Pattern.compile(
        "<input[^>]*name=\"([^\"]+)\"[^>]*value=\"([^\"]*)\"");

    interface ProgressListener {
        void onProgress(String phase, String detail, long currentBytes, long totalBytes);
    }

    static final class Result {
        final boolean ok;
        final File detectedGameFolder;
        final int extractedFiles;
        final String error;

        private Result(boolean ok, File detectedGameFolder, int extractedFiles, String error) {
            this.ok = ok;
            this.detectedGameFolder = detectedGameFolder;
            this.extractedFiles = extractedFiles;
            this.error = error;
        }

        static Result success(File folder, int files) {
            return new Result(true, folder, files, null);
        }

        static Result fail(String error) {
            return new Result(false, null, 0, error);
        }
    }

    private GameFilesImporter() {}

    static File defaultDestinationRoot() {
        File ext = Environment.getExternalStorageDirectory();
        return new File(ext != null ? ext : new File("/storage/emulated/0"), DEFAULT_DEST_DIR);
    }

    static Result importFromUri(Context ctx, Uri uri, String game,
                                ProgressListener progress, AtomicBoolean cancelled) {
        File destRoot = defaultDestinationRoot();
        if (!destRoot.isDirectory() && !destRoot.mkdirs()) {
            return Result.fail("Could not create folder: " + destRoot.getAbsolutePath());
        }
        try (InputStream raw = ctx.getContentResolver().openInputStream(uri)) {
            if (raw == null) {
                return Result.fail("Could not open selected .zip file.");
            }
            int files = extractZipStream(raw, destRoot, progress, cancelled);
            if (cancelled.get()) {
                return Result.fail("Cancelled.");
            }
            if (files == 0) {
                return Result.fail("The selected file did not contain any zip entries.");
            }
            File detected = locateExtractedGameFolder(destRoot, game);
            return Result.success(detected != null ? detected : destRoot, files);
        } catch (IOException e) {
            if (cancelled.get()) {
                return Result.fail("Cancelled.");
            }
            return Result.fail("Extraction failed: " + e.getMessage());
        }
    }

    static Result importFromUrl(String rawUrl, String game,
                                ProgressListener progress, AtomicBoolean cancelled) {
        String trimmed = rawUrl != null ? rawUrl.trim() : "";
        if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) {
            return Result.fail("Enter an https:// or http:// link.");
        }
        File destRoot = defaultDestinationRoot();
        if (!destRoot.isDirectory() && !destRoot.mkdirs()) {
            return Result.fail("Could not create folder: " + destRoot.getAbsolutePath());
        }

        File tempZip = new File(destRoot, ".dfg_download_gamefiles.zip");
        try {
            String startUrl = normalizeDownloadUrl(trimmed);
            downloadArchive(startUrl, tempZip, progress, cancelled);
            if (cancelled.get()) {
                return Result.fail("Cancelled.");
            }
            if (!looksLikeZip(tempZip)) {
                return Result.fail(
                    "The link returned a web page instead of a .zip file. "
                    + "If this is a private Google Drive file, either download it with the Google Drive app first "
                    + "and use \"Pick .zip from Phone\", or set Drive sharing to \"Anyone with the link\".");
            }
            int files;
            try (InputStream in = new BufferedInputStream(new FileInputStream(tempZip), IO_BUFFER_SIZE)) {
                files = extractZipStream(in, destRoot, progress, cancelled);
            }
            if (cancelled.get()) {
                return Result.fail("Cancelled.");
            }
            if (files == 0) {
                return Result.fail("Downloaded archive contained no files.");
            }
            File detected = locateExtractedGameFolder(destRoot, game);
            return Result.success(detected != null ? detected : destRoot, files);
        } catch (IOException e) {
            if (cancelled.get()) {
                return Result.fail("Cancelled.");
            }
            return Result.fail("Download/extract failed: " + e.getMessage());
        } finally {
            if (tempZip.exists()) {
                tempZip.delete();
            }
        }
    }

    static String normalizeDownloadUrl(String url) {
        Matcher m = GDRIVE_FILE_D.matcher(url);
        if (m.find()) {
            return "https://drive.usercontent.google.com/download?id=" + m.group(1) + "&export=download&confirm=t";
        }
        Matcher m2 = GDRIVE_ID_PARAM.matcher(url);
        if (m2.find()) {
            return "https://drive.usercontent.google.com/download?id=" + m2.group(1) + "&export=download&confirm=t";
        }
        return url;
    }

    private static void downloadArchive(String initialUrl, File outFile,
                                        ProgressListener progress, AtomicBoolean cancelled) throws IOException {
        Map<String, String> cookies = new LinkedHashMap<>();
        String currentUrl = initialUrl;
        boolean retriedHtmlForm = false;

        for (int hop = 0; hop < MAX_REDIRECTS; hop++) {
            if (cancelled.get()) {
                throw new IOException("Cancelled");
            }
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(30000);
            conn.setRequestProperty("User-Agent", "DFGZeroHour/1.0 Android");
            if (!cookies.isEmpty()) {
                StringBuilder ck = new StringBuilder();
                for (Map.Entry<String, String> e : cookies.entrySet()) {
                    if (ck.length() > 0) ck.append("; ");
                    ck.append(e.getKey()).append('=').append(e.getValue());
                }
                conn.setRequestProperty("Cookie", ck.toString());
            }

            int code = conn.getResponseCode();
            collectCookies(conn, cookies);

            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) {
                    throw new IOException("Redirect without Location header (HTTP " + code + ")");
                }
                currentUrl = new URL(new URL(currentUrl), loc).toString();
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("HTTP " + code + " from server");
            }

            String contentType = conn.getContentType();
            if (!retriedHtmlForm && contentType != null && contentType.toLowerCase(Locale.US).contains("text/html")) {
                String html = readSmallText(conn.getInputStream(), 256 * 1024);
                conn.disconnect();
                String nextUrl = extractGoogleDriveConfirmUrl(currentUrl, html);
                if (nextUrl != null) {
                    retriedHtmlForm = true;
                    currentUrl = nextUrl;
                    continue;
                }
                throw new IOException(
                    "Link returned an HTML login or warning page (make sure Drive sharing allows download, "
                    + "or download in the Google Drive app and use Pick .zip from Phone)");
            }

            long total = conn.getContentLengthLong();
            long downloaded = 0;
            long lastReport = 0;
            try (InputStream in = new BufferedInputStream(conn.getInputStream(), IO_BUFFER_SIZE);
                 BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(outFile, false), IO_BUFFER_SIZE)) {
                byte[] buf = new byte[IO_BUFFER_SIZE];
                int n;
                while ((n = in.read(buf)) > 0) {
                    if (cancelled.get()) {
                        throw new IOException("Cancelled");
                    }
                    out.write(buf, 0, n);
                    downloaded += n;
                    if (downloaded - lastReport >= 512 * 1024) {
                        lastReport = downloaded;
                        progress.onProgress("Downloading", formatTransfer(downloaded, total), downloaded, total);
                    }
                }
                out.flush();
            } finally {
                conn.disconnect();
            }
            progress.onProgress("Downloading", formatTransfer(downloaded, total), downloaded, total);
            return;
        }
        throw new IOException("Too many redirects while downloading");
    }

    private static void collectCookies(HttpURLConnection conn, Map<String, String> cookies) {
        Map<String, List<String>> headers = conn.getHeaderFields();
        if (headers == null) return;
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
            if (entry.getKey() == null || !entry.getKey().equalsIgnoreCase("Set-Cookie") || entry.getValue() == null) {
                continue;
            }
            for (String raw : entry.getValue()) {
                int semi = raw.indexOf(';');
                String pair = semi >= 0 ? raw.substring(0, semi) : raw;
                int eq = pair.indexOf('=');
                if (eq > 0) {
                    cookies.put(pair.substring(0, eq).trim(), pair.substring(eq + 1).trim());
                }
            }
        }
    }

    private static String extractGoogleDriveConfirmUrl(String baseUrl, String html) {
        Matcher actionMatcher = HTML_ACTION.matcher(html);
        if (!actionMatcher.find()) {
            return null;
        }
        String action = actionMatcher.group(1).replace("&amp;", "&");
        StringBuilder query = new StringBuilder();
        Matcher inputMatcher = HTML_INPUT.matcher(html);
        while (inputMatcher.find()) {
            String k = inputMatcher.group(1);
            String v = inputMatcher.group(2);
            if (k.isEmpty()) continue;
            if (query.length() > 0) query.append('&');
            query.append(Uri.encode(k)).append('=').append(Uri.encode(v));
        }
        if (query.length() == 0) {
            return null;
        }
        try {
            String resolved = new URL(new URL(baseUrl), action).toString();
            return resolved + (resolved.contains("?") ? "&" : "?") + query;
        } catch (Exception e) {
            return null;
        }
    }

    private static String readSmallText(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = in.read(buf)) > 0) {
            int take = Math.min(n, maxBytes - total);
            if (take > 0) {
                out.write(buf, 0, take);
                total += take;
            }
            if (total >= maxBytes) break;
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static boolean looksLikeZip(File file) {
        if (!file.isFile() || file.length() < 4) {
            return false;
        }
        byte[] magic = new byte[4];
        try (FileInputStream in = new FileInputStream(file)) {
            return in.read(magic) == 4 && magic[0] == 'P' && magic[1] == 'K';
        } catch (IOException e) {
            return false;
        }
    }

    private static int extractZipStream(InputStream rawIn, File destRoot,
                                        ProgressListener progress, AtomicBoolean cancelled) throws IOException {
        String rootCanonical = destRoot.getCanonicalPath();
        String rootPrefix = rootCanonical.endsWith(File.separator) ? rootCanonical : rootCanonical + File.separator;

        int extractedFiles = 0;
        long totalWritten = 0;
        long lastReport = 0;
        byte[] buf = new byte[IO_BUFFER_SIZE];

        try (ZipInputStream zin = new ZipInputStream(new BufferedInputStream(rawIn, IO_BUFFER_SIZE))) {
            ZipEntry entry;
            while ((entry = zin.getNextEntry()) != null) {
                if (cancelled.get()) {
                    throw new IOException("Cancelled");
                }
                String relName = entry.getName().replace('\\', '/');
                while (relName.startsWith("/")) {
                    relName = relName.substring(1);
                }
                if (relName.isEmpty() || relName.contains("..")) {
                    zin.closeEntry();
                    continue;
                }
                File outFile = new File(destRoot, relName);
                String outCanonical = outFile.getCanonicalPath();
                if (!outCanonical.equals(rootCanonical) && !outCanonical.startsWith(rootPrefix)) {
                    throw new IOException("Unsafe path in zip archive: " + relName);
                }
                if (entry.isDirectory()) {
                    if (!outFile.isDirectory() && !outFile.mkdirs()) {
                        throw new IOException("Could not create directory: " + outFile.getAbsolutePath());
                    }
                    zin.closeEntry();
                    continue;
                }
                File parent = outFile.getParentFile();
                if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                    throw new IOException("Could not create directory: " + parent.getAbsolutePath());
                }
                String shortName = outFile.getName();
                try (BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(outFile, false), IO_BUFFER_SIZE)) {
                    int n;
                    while ((n = zin.read(buf)) > 0) {
                        if (cancelled.get()) {
                            throw new IOException("Cancelled");
                        }
                        out.write(buf, 0, n);
                        totalWritten += n;
                        if (totalWritten - lastReport >= 1024 * 1024) {
                            lastReport = totalWritten;
                            progress.onProgress("Extracting",
                                String.format(Locale.US, "%s (%d MB extracted)", shortName, totalWritten / (1024 * 1024)),
                                totalWritten, -1);
                        }
                    }
                    out.flush();
                }
                extractedFiles++;
                progress.onProgress("Extracting",
                    String.format(Locale.US, "%s (%d files, %d MB)", shortName, extractedFiles, totalWritten / (1024 * 1024)),
                    totalWritten, -1);
                zin.closeEntry();
            }
        }
        return extractedFiles;
    }

    private static File locateExtractedGameFolder(File destRoot, String game) {
        if (SetupActivity.isValidGameFolder(destRoot, game)) {
            return destRoot;
        }
        File preferred = new File(destRoot, "DFG_ZeroHour_GameFiles");
        if (SetupActivity.isValidGameFolder(preferred, game)) {
            return preferred;
        }
        return SetupActivity.findGameFolderBelow(destRoot, game);
    }

    private static String formatTransfer(long done, long total) {
        long doneMb = done / (1024 * 1024);
        if (total > 0) {
            long totalMb = Math.max(1, total / (1024 * 1024));
            int pct = (int) Math.min(100, (done * 100L) / total);
            return String.format(Locale.US, "%d / %d MB (%d%%)", doneMb, totalMb, pct);
        }
        return String.format(Locale.US, "%d MB downloaded", doneMb);
    }
}
