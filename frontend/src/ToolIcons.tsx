const paths = {
  upscale: 'M14 4h6v6m0-6-7 7M10 20H4v-6m0 6 7-7',
  remove: 'M12 3a9 9 0 1 0 0 18V3ZM16 4l1 .6M20 8l.5 1M21 13l-.25 1M19 17l-1 1M15.5 20.25l-.5 .15',
  studio: 'm12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4L12 3ZM4 3v4M2 5h4M20 17v4m-2-2h4',
  convert: 'M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4',
  qr: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h4m-7 3v1m7-7v.1M18 21h3',
  images: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 17l5-5 4 4 4-5 5 5M14 9h.1',
  documents: 'M6 3h8l5 5v13H5V3h1m8 0v5h5m-11 5h8m-8 4h6',
  pdf: 'M5 8V5a2 2 0 0 1 2-2h9l4 4v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2M3 16v-5h1.5a1.5 1.5 0 0 1 0 3H3m6 2v-5h1a2.5 2.5 0 0 1 0 5H9Zm6 0v-5h2.5M15 14h2',
}

export function ToolIcon({ name }: { name: keyof typeof paths }) {
  return <svg className="tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>
}

export function UploadArt({ image }: { image: boolean }) {
  return <svg className="upload-art" viewBox="0 0 160 110" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="card-sky" x1="0" y1="0" x2="1" y2="1">
        <stop stopColor="#9898ff"/><stop offset="1" stopColor="#5655e6"/>
      </linearGradient>
    </defs>
    <g transform="rotate(-16 70 60)">
      <rect x="34" y="21" width="72" height="70" rx="11" fill="#6bd9e6" stroke="white" strokeWidth="3"/>
      <path d="M37 67 54 46l21 32H37Z" fill="#41bacf"/>
    </g>
    <g transform="rotate(12 95 60)">
      <rect x="57" y="17" width="74" height="72" rx="11" fill="#c6bcff" stroke="white" strokeWidth="3"/>
      <path d="M86 28h34m-34 7h34" stroke="white" strokeWidth="3" strokeLinecap="round" opacity=".8"/>
    </g>
    <rect x="44" y="29" width="76" height="68" rx="12" fill="white" stroke="#dee1ff"/>
    {image ? <>
      <rect x="50" y="35" width="64" height="52" rx="7" fill="url(#card-sky)"/>
      <circle cx="96" cy="50" r="7" fill="#ffdf93"/>
      <path d="m51 76 16-20q3-4 6 0l17 21H51" fill="#e1e2ff"/>
      <path d="m50 79 15-12q4-3 10 1l8 5 13-9q4-3 8 0l10 8v8q0 7-7 7H57q-7 0-7-7Z" fill="#b9bbff"/>
    </> : <>
      <rect x="52" y="39" width="23" height="16" rx="4" fill="url(#card-sky)"/>
      <path d="M82 42h26M82 51h16M55 64h52M55 73h43M55 82h31" stroke="#afb2ff" strokeWidth="4" strokeLinecap="round"/>
    </>}
    <circle cx="114" cy="85" r="16" fill="#5654e6" stroke="white" strokeWidth="3"/>
    <path d="M114 92V78m-6 6 6-6 6 6" stroke="white" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="m32 5 2.6 7.4L42 15l-7.4 2.6L32 25l-2.6-7.4L22 15l7.4-2.6ZM144 54l2 5 5 2-5 2-2 5-2-5-5-2 5-2Z" fill="#8886fc"/>
    <circle cx="16" cy="67" r="3" fill="#46c8df"/><circle cx="130" cy="10" r="3" fill="#ffbf64"/>
  </svg>
}
