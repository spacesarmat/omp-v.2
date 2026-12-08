---
type: integration-spec
status: proposed
tags: [player]
---

# Player Integration

Создать общий Player API, чтобы UI и сценарии не зависели от движка.

Android: 2160player рассматривается для нативной интеграции; до решения проверить API, лицензию, packaging, ABI, lifecycle, форматы и remote controls.

iOS: AVFoundation — кандидат на playback engine через Swift bridge.

Общие contracts должны описывать playback state, media source, tracks, subtitles, seek, volume, errors, capabilities и lifecycle. Возможности зависят от движка и платформы.
