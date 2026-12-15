import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../stores/app-store";
import { useAppearanceMedia } from "../lib/appearance-media";
import mascotUrl from "../assets/brand/home-mascot.webp";

export function HomeMascotLogo() {
  const asset = useAppearanceMedia().home;
  const [failedUrl, setFailedUrl] = useState<string>();
  const home = asset?.url === failedUrl ? null : asset;
  const size = useAppStore((state) => state.settings?.homeMediaSize ?? 256);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoUrl = home?.mimeType.startsWith("video/") ? home.url : undefined;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoUrl) return;
    const updatePlayback = () => {
      if (document.hidden || !document.hasFocus()) {
        video.pause();
      } else {
        void video.play().catch((error) => {
          // 切到后台时 pause() 会中断尚未完成的播放请求。
          if (error.name !== "AbortError" && videoRef.current === video) setFailedUrl(videoUrl);
        });
      }
    };
    updatePlayback();
    window.addEventListener("focus", updatePlayback);
    window.addEventListener("blur", updatePlayback);
    document.addEventListener("visibilitychange", updatePlayback);
    return () => {
      window.removeEventListener("focus", updatePlayback);
      window.removeEventListener("blur", updatePlayback);
      document.removeEventListener("visibilitychange", updatePlayback);
    };
  }, [videoUrl]);

  return (
    <span
      className="home-mascot-logo"
      data-testid="home-mascot-logo"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {videoUrl ? (
        <video key={videoUrl} ref={videoRef} className="home-mascot-media" src={videoUrl} width={size} height={size}
          muted loop playsInline disablePictureInPicture onError={() => setFailedUrl(videoUrl)} />
      ) : (
        <img className={home ? "home-mascot-media" : "home-mascot-dinosaur"}
          src={home?.url ?? mascotUrl} alt="" width={size} height={size} draggable={false}
          onError={() => { if (home) setFailedUrl(home.url); }} />
      )}
    </span>
  );
}
