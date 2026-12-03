# Правила ProGuard/R8 для OMP Phone.
# Compose и Material3 поставляют собственные consumer-правила, здесь только
# то, что специфично для приложения.

# Сохраняем имена классов приложения для читаемых стектрейсов в релизе.
-keepnames class com.omp.phone.** { *; }

# Модели данных сериализуются/логируются по именам полей.
-keepclassmembers class com.omp.phone.data.** {
    <fields>;
}
