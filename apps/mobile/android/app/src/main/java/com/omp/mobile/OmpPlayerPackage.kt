package com.omp.mobile

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.react.uimanager.ViewManager
import com.omp.mobile.generated.NativeOmpPlayerSpec

/** Manual registration of the player spike module and its view manager. */
class OmpPlayerPackage : BaseReactPackage() {

    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        when (name) {
            NativeOmpPlayerSpec.NAME -> OmpPlayerModule(reactContext)
            else -> null
        }

    override fun getReactModuleInfoProvider(): ReactModuleInfoProvider =
        ReactModuleInfoProvider {
            mapOf(
                NativeOmpPlayerSpec.NAME to
                    ReactModuleInfo(
                        NativeOmpPlayerSpec.NAME,
                        OmpPlayerModule::class.java.name,
                        false,
                        false,
                        false,
                        true,
                    ),
            )
        }

    override fun createViewManagers(
        reactContext: ReactApplicationContext,
    ): List<ViewManager<*, *>> = listOf(OmpPlayerViewManager())
}
