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
import android.content.SharedPreferences;

import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Deterministically builds the optional "DFG Tactical Camera" starter mod directly
 * from the player's own retail INIZH.big / INI.big archive.
 *
 * No retail game files are bundled in the APK. Because the patch rules are strictly
 * deterministic, two friends running identical retail archives generate byte-identical
 * mod files and stay in lockstep sync during multiplayer matches.
 */
final class DfgStarterModBuilder {
    static final String MOD_FOLDER_NAME = "DFG_Tactical_Camera";

    private static final Pattern MAX_CAMERA_HEIGHT = Pattern.compile(
        "(?im)^(\\s*MaxCameraHeight\\s*=\\s*)[0-9]+(?:\\.[0-9]+)?");
    private static final Pattern MIN_CAMERA_HEIGHT = Pattern.compile(
        "(?im)^(\\s*MinCameraHeight\\s*=\\s*)[0-9]+(?:\\.[0-9]+)?");
    private static final Pattern CAMERA_ADJUST_SPEED = Pattern.compile(
        "(?im)^(\\s*CameraAdjustSpeed\\s*=\\s*)[0-9]+(?:\\.[0-9]+)?");

    private DfgStarterModBuilder() {}

    static final class Result {
        final boolean ok;
        final String message;

        Result(boolean ok, String message) {
            this.ok = ok;
            this.message = message;
        }
    }

    static Result buildAndRegisterDisabled(Context ctx) {
        File gameRoot = ModManager.gameRoot(ctx);
        if (gameRoot == null || !gameRoot.isDirectory()) {
            return new Result(false, "Select a valid game folder first.");
        }
        boolean isGenerals = SetupActivity.isGeneralsSelected(ctx);
        File iniArchive = findIniArchive(gameRoot, isGenerals);
        if (iniArchive == null) {
            return new Result(false, isGenerals
                ? "INI.big not found in the selected game folder."
                : "INIZH.big not found in the selected game folder.");
        }

        byte[] rawGameData;
        try {
            rawGameData = extractBigEntry(iniArchive, "data\\ini\\gamedata.ini");
        } catch (IOException e) {
            return new Result(false, "Failed to read " + iniArchive.getName() + ": " + e.getMessage());
        }
        if (rawGameData == null || rawGameData.length == 0) {
            return new Result(false, "Data\\INI\\GameData.ini was not found inside " + iniArchive.getName() + ".");
        }

        String text = new String(rawGameData, StandardCharsets.ISO_8859_1);
        String patched = patchGameDataIni(text);

        File modsRoot = new File(gameRoot, ModManager.MODS_DIR);
        File modDir = new File(modsRoot, MOD_FOLDER_NAME);
        File iniDir = new File(modDir, "Data/INI");
        if (!iniDir.isDirectory() && !iniDir.mkdirs()) {
            return new Result(false, "Could not create folder: " + iniDir.getAbsolutePath());
        }

        File outIni = new File(iniDir, "GameData.ini");
        File outMeta = new File(modDir, "mod.ini");
        try {
            writeBytes(outIni, patched.getBytes(StandardCharsets.ISO_8859_1));
            String gameTag = isGenerals ? "Generals" : "ZeroHour";
            String modMeta =
                "Name = DFG Tactical Camera\n"
                + "Version = 1.0\n"
                + "Author = DFGaming\n"
                + "Kind = Gameplay\n"
                + "Game = " + gameTag + "\n"
                + "Description = Wider tactical camera zoom (520 max height) and snappier camera pan tuned for Android touchscreens. Generated deterministically from your retail archive so friends stay in sync. Toggle ON when both players want tactical zoom, or leave OFF for vanilla 1.04.\n";
            writeBytes(outMeta, modMeta.getBytes(StandardCharsets.UTF_8));
            ModPacker.ensurePacked(modDir);
        } catch (IOException e) {
            return new Result(false, "Could not write starter mod: " + e.getMessage());
        }

        registerDisabledIfAbsent(ctx, isGenerals);
        return new Result(true, "DFG Tactical Camera mod created (OFF by default so vanilla 1.04 stays active until you enable it).");
    }

    private static File findIniArchive(File gameRoot, boolean isGenerals) {
        String primary = isGenerals ? "INI.big" : "INIZH.big";
        File direct = new File(gameRoot, primary);
        if (direct.isFile()) {
            return direct;
        }
        File[] files = gameRoot.listFiles();
        if (files != null) {
            for (File f : files) {
                if (f.isFile() && f.getName().equalsIgnoreCase(primary)) {
                    return f;
                }
            }
        }
        return null;
    }

    private static String patchGameDataIni(String input) {
        String out = replaceFirstGroup(MAX_CAMERA_HEIGHT, input, "520.0");
        out = replaceFirstGroup(MIN_CAMERA_HEIGHT, out, "120.0");
        out = replaceFirstGroup(CAMERA_ADJUST_SPEED, out, "0.25");
        return out;
    }

    private static String replaceFirstGroup(Pattern pattern, String text, String newValue) {
        Matcher m = pattern.matcher(text);
        if (!m.find()) {
            return text;
        }
        StringBuffer sb = new StringBuffer();
        m.appendReplacement(sb, Matcher.quoteReplacement(m.group(1) + newValue));
        m.appendTail(sb);
        return sb.toString();
    }

    private static byte[] extractBigEntry(File bigFile, String wantedNormalizedPath) throws IOException {
        String target = wantedNormalizedPath.toLowerCase(Locale.US).replace('/', '\\');
        long foundOffset = -1;
        int foundSize = -1;
        try (DataInputStream in = new DataInputStream(new BufferedInputStream(new FileInputStream(bigFile), 65536))) {
            byte[] magic = new byte[4];
            in.readFully(magic);
            String sig = new String(magic, StandardCharsets.US_ASCII);
            if (!"BIGF".equals(sig) && !"BIG4".equals(sig)) {
                throw new IOException("Unsupported archive header: " + sig);
            }
            // archive size (4 bytes little-endian, ignored)
            in.readInt();
            int fileCount = in.readInt();
            // header size (4 bytes big-endian, ignored)
            in.readInt();
            if (fileCount < 0 || fileCount > 500000) {
                throw new IOException("Invalid BIG entry count: " + fileCount);
            }
            StringBuilder pathBuf = new StringBuilder(128);
            for (int i = 0; i < fileCount; i++) {
                long offset = in.readInt() & 0xffffffffL;
                int size = in.readInt();
                pathBuf.setLength(0);
                int b;
                while ((b = in.read()) > 0) {
                    pathBuf.append((char) b);
                }
                String entryName = pathBuf.toString().toLowerCase(Locale.US).replace('/', '\\');
                if (entryName.equals(target)) {
                    foundOffset = offset;
                    foundSize = size;
                    break;
                }
            }
        }
        if (foundOffset < 0 || foundSize <= 0 || foundSize > 32 * 1024 * 1024) {
            return null;
        }
        byte[] data = new byte[foundSize];
        try (RandomAccessFile raf = new RandomAccessFile(bigFile, "r")) {
            raf.seek(foundOffset);
            raf.readFully(data);
        }
        return data;
    }

    private static void writeBytes(File file, byte[] bytes) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file, false)) {
            out.write(bytes);
        }
    }

    /**
     * Records the mod as disabled ("0|DFG_Tactical_Camera") if not already listed so
     * ModManager.listMods() does not auto-enable it on first sight.
     */
    private static void registerDisabledIfAbsent(Context ctx, boolean isGenerals) {
        String key = isGenerals ? "mods_order_generals" : "mods_order";
        SharedPreferences prefs = ctx.getSharedPreferences(SetupActivity.PREFS_NAME, Context.MODE_PRIVATE);
        String stored = prefs.getString(key, "");
        for (String line : stored.split("\n")) {
            if (line.length() > 2 && line.substring(2).equals(MOD_FOLDER_NAME)) {
                return;
            }
        }
        String entry = "0|" + MOD_FOLDER_NAME;
        String next = stored.isEmpty() ? entry : stored + "\n" + entry;
        prefs.edit().putString(key, next).apply();
    }
}
