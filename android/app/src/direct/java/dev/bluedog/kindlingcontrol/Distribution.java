package dev.bluedog.kindlingcontrol;

import com.getcapacitor.BridgeActivity;

/** GitHub APK build: adds the in-app updater. */
final class Distribution {
    private Distribution() {}

    static void registerPlugins(BridgeActivity activity) {
        activity.registerPlugin(AppUpdaterPlugin.class);
    }
}
