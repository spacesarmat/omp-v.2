# Правила ProGuard/R8 для OMP TV.
-keepnames class com.omp.tv.** { *; }

-keepclassmembers class com.omp.tv.data.** {
    <fields>;
}
