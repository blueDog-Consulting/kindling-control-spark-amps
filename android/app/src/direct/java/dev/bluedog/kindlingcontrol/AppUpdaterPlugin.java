package dev.bluedog.kindlingcontrol;

import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/**
 * In-app updates for the APK from GitHub Releases (the "direct" flavour only; the Google Play build has no
 * such plugin). The web app (src/app/updates.js) finds the update; this downloads it, checks its SHA-256
 * against GitHub's digest, checks it is a newer build of this app, and opens the system installer, which
 * asks the user to confirm and refuses an APK signed with a different key.
 */
@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {

    static final String DOWNLOAD_PREFIX =
        "https://github.com/bluedog-consulting/kindling-control-spark-amps/releases/download/";
    private static final Pattern NAME = Pattern.compile("kindling-control-[0-9A-Za-z.-]+-android\\.apk");
    /** What may follow DOWNLOAD_PREFIX: one tag segment and the file name. No '/', '%', '?' or '#' anywhere
     *  else, so no dot segments (plain or percent-encoded) can lead to another repository. */
    private static final Pattern REST = Pattern.compile("v[0-9A-Za-z.-]+/([^/%?#\\\\]+)");
    private static final String PLAY_STORE = "com.android.vending";

    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    private File updatesDir() {
        return new File(getContext().getCacheDir(), "updates");
    }

    @SuppressWarnings("deprecation")
    private String installer() {
        PackageManager pm = getContext().getPackageManager();
        String pkg = getContext().getPackageName();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                return pm.getInstallSourceInfo(pkg).getInstallingPackageName();
            }
            return pm.getInstallerPackageName(pkg);
        } catch (Exception e) {
            return null;
        }
    }

    @SuppressWarnings("deprecation")
    private long versionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode;
    }

    private boolean canInstall() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getContext().getPackageManager().canRequestPackageInstalls();
    }

    /** { available, canInstall, versionName, versionCode }. Not available when Google Play installed the app. */
    @PluginMethod
    public void info(PluginCall call) {
        JSObject ret = new JSObject();
        // A debug-signed build (PR test APKs) can never update to a release-signed one: Android refuses it.
        boolean debuggable = (getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        ret.put("available", !debuggable && !PLAY_STORE.equals(installer()));
        ret.put("canInstall", canInstall());
        try {
            PackageInfo self = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            ret.put("versionName", self.versionName);
            ret.put("versionCode", versionCode(self));
        } catch (PackageManager.NameNotFoundException ignored) {}
        call.resolve(ret);
    }

    /** download({ url, sha256, size, name }) -> { file }. Emits "progress" { received, total }. */
    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url", "");
        String name = call.getString("name", "");
        String sha256 = call.getString("sha256", "").toLowerCase(Locale.ROOT);
        long size = call.getLong("size", 0L);
        java.util.regex.Matcher rest = url.toLowerCase(Locale.ROOT).startsWith(DOWNLOAD_PREFIX)
            ? REST.matcher(url.substring(DOWNLOAD_PREFIX.length()))
            : null;
        if (rest == null || !rest.matches()) {
            call.reject("not a KindlingControl release file");
            return;
        }
        if (!NAME.matcher(name).matches() || !name.equals(rest.group(1))) {
            call.reject("unexpected file name");
            return;
        }
        if (!sha256.matches("[0-9a-f]{64}")) {
            call.reject("missing checksum");
            return;
        }
        worker.execute(() -> {
            File dir = updatesDir();
            File part = new File(dir, name + ".part");
            File file = new File(dir, name);
            HttpURLConnection conn = null;
            try {
                // only one update is kept: clear older downloads
                File[] old = dir.listFiles();
                if (old != null) for (File f : old) f.delete();
                if (!dir.isDirectory() && !dir.mkdirs()) throw new Exception("couldn't create the download folder");
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setInstanceFollowRedirects(true); // github.com redirects to its file host, https only
                conn.setConnectTimeout(20000);
                conn.setReadTimeout(30000);
                int status = conn.getResponseCode();
                if (status != 200) throw new Exception("download failed (" + status + ")");
                if (!"https".equals(conn.getURL().getProtocol())) throw new Exception("download was redirected off https");
                long total = conn.getContentLengthLong() > 0 ? conn.getContentLengthLong() : size;
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long received = 0;
                long last = 0;
                try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(part)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        digest.update(buf, 0, n);
                        out.write(buf, 0, n);
                        received += n;
                        if (received - last > 128 * 1024) {
                            last = received;
                            progress(received, total);
                        }
                    }
                }
                StringBuilder hex = new StringBuilder();
                for (byte b : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", b));
                if (!hex.toString().equals(sha256)) {
                    throw new Exception("the downloaded file is damaged (checksum mismatch); nothing was installed");
                }
                checkPackage(part);
                if (!part.renameTo(file)) throw new Exception("couldn't save the download");
                progress(received, received);
                JSObject ret = new JSObject();
                ret.put("file", name);
                call.resolve(ret);
            } catch (Exception e) {
                part.delete();
                call.reject(e.getMessage() != null ? e.getMessage() : e.toString());
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    /** The APK must be this app (same package) and a newer build, or the installer would only fail later. */
    @SuppressWarnings("deprecation")
    private void checkPackage(File apk) throws Exception {
        PackageManager pm = getContext().getPackageManager();
        PackageInfo next = pm.getPackageArchiveInfo(apk.getPath(), 0);
        if (next == null) throw new Exception("the download isn't an Android app");
        if (!getContext().getPackageName().equals(next.packageName)) throw new Exception("the download is a different app");
        PackageInfo self = pm.getPackageInfo(getContext().getPackageName(), 0);
        if (versionCode(next) <= versionCode(self)) throw new Exception("the download isn't newer than this app");
    }

    private void progress(long received, long total) {
        JSObject p = new JSObject();
        p.put("received", received);
        p.put("total", total);
        notifyListeners("progress", p);
    }

    /**
     * install({ file }) -> { status: 'started' | 'permission' }. 'permission': Android needs the user to allow
     * installs from this app first; its settings screen is opened, and the user presses Install again after.
     */
    @PluginMethod
    public void install(PluginCall call) {
        String name = call.getString("file", "");
        File file = new File(updatesDir(), name);
        if (!NAME.matcher(name).matches() || !file.isFile()) {
            call.reject("download the update first");
            return;
        }
        JSObject ret = new JSObject();
        if (!canInstall()) {
            Intent settings = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + getContext().getPackageName())
            );
            settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                getContext().startActivity(settings); // some devices have no screen for this setting
            } catch (Exception e) {
                call.reject("allow installs from KindlingControl in Android's settings (Apps → Special app access), then try again");
                return;
            }
            ret.put("status", "permission");
            call.resolve(ret);
            return;
        }
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
        } catch (Exception e) {
            call.reject("couldn't open the installer: " + e.getMessage());
            return;
        }
        ret.put("status", "started");
        call.resolve(ret);
    }
}
