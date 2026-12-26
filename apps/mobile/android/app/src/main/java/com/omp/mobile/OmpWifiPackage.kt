package com.omp.mobile

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.omp.mobile.generated.NativeOmpWifiSpec

/**
 * Manual registration of [OmpWifiModule] (plan task 14), mirroring
 * OmpNsdPackage: RN 0.89 codegen generates only the abstract Java spec class
 * for app-embedded TurboModules (no ReactPackage), so the module is
 * registered here by hand and added to `MainApplication`'s PackageList.
 * [BaseReactPackage] + `isTurboModule = true` follows the RN 0.89
 * turbo-module delegate path (see OmpTorrentEnginePackage KDoc).
 */
class OmpWifiPackage : BaseReactPackage() {

    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        when (name) {
            NativeOmpWifiSpec.NAME -> OmpWifiModule(reactContext)
            else -> null
        }

    override fun getReactModuleInfoProvider(): ReactModuleInfoProvider =
        ReactModuleInfoProvider {
            mapOf(
                NativeOmpWifiSpec.NAME to
                    ReactModuleInfo(
                        NativeOmpWifiSpec.NAME,
                        OmpWifiModule::class.java.name,
                        false, // canOverrideExistingModule
                        false, // needsEagerInit
                        false, // isCxxModule
                        true, // isTurboModule
                    ),
            )
        }
}