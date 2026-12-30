package dev.bluedog.kindlingcontrol;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugins that live in this app (not in npm packages) are registered before the bridge starts.
        // Which ones depends on the build flavour: src/direct/ or src/play/ (app/build.gradle).
        Distribution.registerPlugins(this);
        super.onCreate(savedInstanceState);
    }
}
