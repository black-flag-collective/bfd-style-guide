import { Download } from "lucide-react";
import { SectionHeader } from "@/components/SectionHeader";

const assets = [
  { name: "BFD — dark", file: "/logos/bfd-dark.svg", description: "For light backgrounds", light: false },
  { name: "BFD — light", file: "/logos/bfd-light.svg", description: "For dark backgrounds", light: true },
  { name: "Favicon", file: "/favicon.svg", description: "BFD wordmark for browser tabs", light: false },
];

const guidelines = [
  { title: "One company, one mark", description: "The company is BFD. The wordmark is the only mark, including compact navigation, app icons, documents and social profiles." },
  { title: "Official artwork", description: "Use the supplied wordmark files from BFD Studio. Do not redraw the letters or substitute typed text for the artwork." },
  { title: "Proportions", description: "Preserve the artwork’s natural 2097:700 aspect ratio. Never stretch, crop or combine it with another company mark." },
  { title: "Contrast", description: "Use the dark wordmark on light backgrounds and the light wordmark on dark backgrounds. Keep enough clear space to read all three letters." },
  { title: "Retired marks", description: "The flag, ensign, full-name lockup and character mark are retired. Do not use them in new work or as secondary marks." },
];

export function LogoSection() {
  return (
    <section id="logo" className="relative bg-bf-paper py-16 sm:py-24">
      <div className="px-4 sm:px-8 md:px-12 lg:px-16">
        <div className="max-w-6xl mx-auto">
          <SectionHeader number="01" title="BFD wordmark" description="The wordmark is our only company mark. Use the official artwork from BFD Studio in every application." />
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
            <div className="bg-bf-text rounded-lg p-6 flex flex-col items-center justify-center aspect-[4/3]">
              <img src="/logos/bfd-light.svg" alt="BFD wordmark on dark background" className="w-[62%] max-w-[300px] h-auto" />
              <p className="mt-4 text-xs text-bf-bg uppercase tracking-wider">Light wordmark</p>
            </div>
            <div className="bg-bf-bg rounded-lg p-6 flex flex-col items-center justify-center aspect-[4/3]">
              <img src="/logos/bfd-dark.svg" alt="BFD wordmark on light background" className="w-[62%] max-w-[300px] h-auto" />
              <p className="mt-4 text-xs text-bf-muted uppercase tracking-wider">Dark wordmark</p>
            </div>
          </div>
          <h3 className="text-sm font-medium text-bf-text mb-4 uppercase tracking-wider">Download official assets</h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-8">
            {assets.map(asset => (
              <a key={asset.file} href={asset.file} download className="border border-bf-border rounded-lg px-4 py-3 flex items-center gap-3 text-bf-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-bf-cobalt">
                <span className={`w-12 h-12 shrink-0 rounded-md flex items-center justify-center ${asset.light ? "bg-bf-text" : "bg-bf-bg"}`}>
                  <img src={asset.file} alt="" className="w-9 h-9 object-contain" />
                </span>
                <span className="flex-1"><strong className="block text-sm">{asset.name}</strong><span className="text-xs text-bf-muted">{asset.description}</span></span>
                <Download size={16} aria-hidden="true" />
              </a>
            ))}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {guidelines.map(item => (
              <div key={item.title} className="border-t border-bf-border pt-4">
                <h3 className="font-medium text-sm text-bf-text mb-2">{item.title}</h3>
                <p className="text-sm text-bf-muted leading-relaxed">{item.description}</p>
              </div>
            ))}
          </div>
          <p className="mt-6 text-sm text-bf-muted">Brand reference: <a className="underline text-bf-text" href="https://bfd.studio">BFD Studio</a>.</p>
        </div>
      </div>
    </section>
  );
}
