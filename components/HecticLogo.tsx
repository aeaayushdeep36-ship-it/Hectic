"use client";

export function HecticLogo({
  size = 28,
  alt = "",
}: {
  readonly size?: number;
  readonly alt?: string;
}) {
  return (
    <img
      src="/hectic-logo.jpg"
      alt={alt}
      width={size}
      height={size}
      className="object-cover rounded-[2px] border border-[#D4AF6A]/35 shrink-0"
      style={{ width: size, height: size }}
    />
  );
}
