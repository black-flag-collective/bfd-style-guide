interface BrandLogoProps {
  variant?: "dark" | "light";
  className?: string;
  size?: "sm" | "md" | "lg";
}

const sizeMap = { sm: 72, md: 96, lg: 144 };

export function BrandLogo({ variant = "dark", className = "", size = "md" }: BrandLogoProps) {
  const width = sizeMap[size];
  return (
    <img
      src={`/logos/bfd-${variant}.svg`}
      width={width}
      height={width * 700 / 2097}
      className={`object-contain ${className}`}
      alt="BFD"
    />
  );
}
