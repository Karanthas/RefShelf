const icons = {
  cloud: 'M7 19h11a4.5 4.5 0 0 0 .4-9A7 7 0 0 0 5 9.5 4.9 4.9 0 0 0 7 19Z',
  sync: 'M20 11a8 8 0 0 0-14-4L4 9m0-5v5h5M4 13a8 8 0 0 0 14 4l2-2m0 5v-5h-5',
  settings:'M10 2h4l.6 2.7 2 .9L19 4.2l2.8 3-1.5 2.3.8 1.9 1 .1v3l-2.4.7-.9 1.8 1 2-2.9 2.5-2.2-1.4-2.1.5L12 22H9l-.5-2.5-1.8-1-2.5 1.1L2 16.4l1.7-2-.5-2-1.2-.5V9l2.5-.6.9-1.8-1-2L7.5 3l1.8 1.2z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
  move:'M14 8V4H3v16h11v-4 M8 12h13m-4-4 4 4-4 4',
  all: 'M4 4v16 M8 4v16 M12 6v14 M15 4l5 15',
  inbox: 'M3 14l3-9h12l3 9v5H3z M3 14h5l2 2h4l2-2h5',
  star: 'M12 3l2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.5 6.3-.9Z',
  check: 'm5 12 4 4L19 6',
  review: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7.5v5 M12 16h.01',
  trash: 'M3 6h18 M9 6V3h6v3 M5.5 6l1 14h11l1-14 M10 10v6 M14 10v6',
  folder: 'M3 7V5h7l2 2h7a2 2 0 0 1 2 2v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z M3 10h18',
  plus: 'M12 5v14 M5 12h14', minus:'M5 12h14', close:'m6 6 12 12 M18 6 6 18',
  list: 'M8 6h13M8 12h13M8 18h13 M3 6h.2 M3 12h.2 M3 18h.2',
  grid: 'M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z',
  sort: 'M3 6h12 M3 11h9 M3 16h6 M17 10v10l-3-3 M17 20l3-3',
  export: 'M12 15V3 M8 7l4-4 4 4 M6 10H4v10h16V10h-2',
  add: 'M12 3v12 M8 11l4 4 4-4 M4 15v5h16v-5',
  database: 'M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0 M4 6v12a8 3 0 0 0 16 0V6 M4 12a8 3 0 0 0 16 0',
  copy:'M9 8h11v13H9z M15 5V3H4v13h2',
  link:'M10 13a5 5 0 0 0 7 .4l3-3a5 5 0 0 0-7-7l-1.7 1.7 M14 11a5 5 0 0 0-7-.4l-3 3a5 5 0 0 0 7 7l1.7-1.7',
  note:'M4 4h16v11l-5 5H4z M15 20v-5h5 M8 9h8 M8 13h3',
  doc:'M6 3h8l5 5v13H5V3z M14 3v6h5 M9 13h6 M9 17h4',
  word:'M6 3h8l5 5v13H5V3z M14 3v6h5 M8 12l1.4 5 1.6-4 1.6 4 1.4-5',
  panels:'M3 5h18v14H3z M9 5v14',
  open:'M12 5H4v15h15v-8 M15 4h5v5 M11 13l9-9',
  restore:'M4 9a8.5 8.5 0 1 1 1 9 M4 4v6h6',
  info:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 16.5v-5 M12 8h.01',
  tag: 'M3 4h9l9 9-8 8-10-10z M8 8h.01',
  scan:'M3 8V4h5m8 0h5v4m0 8v4h-5m-8 0H3v-4M8 10h8M8 14h6',
  ocr:'M4 5h12M10 5v14M6 19h6m1-6 3 3 5-6',
  translate:'M3 6h12M9 3v3m3 0c-1 6-5 9-9 11M6 10l5 5m1 6 5-12 5 12m-8-4h6',
  lookup:'M15 9a6 6 0 1 1-12 0 6 6 0 1 1 12 0 M5 9h8 M9 3c-3.5 3.5-3.5 8.5 0 12 3.5-3.5 3.5-8.5 0-12 M13.5 13.5 21 21',
  columns:'M3 5h18v14H3z M11 5v14 M16 5v14',
  filter:'M3 6h18 M6 12h12 M10 18h4',
  versions:'M9 4h11v13H9z M5 8H4v13h11v-1',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6',
  pause:'M8 5v14 M16 5v14', play:'M6 4l13 8-13 8z',
  arrow:'m9 6 6 6-6 6', down:'m6 9 6 6 6-6',
  book: 'M12 6q-4-3-10-1v14q5-2 10 1 5-3 10-1V5q-6-2-10 1v14'
}
export type IconName = keyof typeof icons
export function Icon({name, size=18, solid=false}: {name:IconName;size?:number;solid?:boolean}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill={solid ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={icons[name]}/></svg>
}

export function PaperStack() {
  return <svg className="paper-stack" width="212" height="166" viewBox="0 0 212 166" fill="none" aria-hidden>
    <defs>
      <linearGradient id="back" x2=".2" y2="1"><stop stopColor="#f3faff"/><stop offset="1" stopColor="#bfd8fc"/></linearGradient>
      <linearGradient id="front" x2=".2" y2="1"><stop stopColor="#fff"/><stop offset="1" stopColor="#f1f7ff"/></linearGradient>
      <linearGradient id="seal" x2=".3" y2="1"><stop stopColor="#81ceff"/><stop offset=".65" stopColor="#3089f9"/><stop offset="1" stopColor="#2868eb"/></linearGradient>
      <linearGradient id="chart" x2="0" y2="1"><stop stopColor="#91bdff"/><stop offset="1" stopColor="#b1d4ff" stopOpacity=".12"/></linearGradient>
    </defs>
    {[-17,17].map((angle,i)=><g key={angle} transform={`rotate(${angle} 106 127) translate(${i ? 15 : -15} 10)`}>
      <rect x="64" y="20" width="84" height="110" rx="8" fill="url(#back)" stroke="#a6c6f4"/>
      <path d="M74 36h38 M74 44h62 M74 51h58 M74 58h60 M74 65h55 M74 72h62 M74 79h56 M74 86h54 M74 93h59 M74 100h62" stroke="#96bdee" strokeWidth="2" opacity=".65"/>
    </g>)}
    <g className="top-sheet">
      <rect x="60" y="12" width="92" height="120" rx="9" fill="url(#front)" stroke="#bad1f1"/>
      <path d="M73 29h53 M73 36h35" stroke="#6e97d3" strokeWidth="4" strokeLinecap="round"/>
      <path d="M73 46h66 M73 51h57 M73 56h62 M73 100h66 M73 105h56 M73 110h37 M73 115h43" stroke="#c3d5ec" strokeWidth="2" strokeLinecap="round"/>
      <path d="M73 92V85c12-1 16-17 27-9 12 10 15-9 23-4 8 4 11-5 16-9v29" fill="url(#chart)"/>
      <path d="M73 85c12-1 16-17 27-9 12 10 15-9 23-4 8 4 11-5 16-9" stroke="#5294f1" strokeWidth="2" strokeLinecap="round"/>
    </g>
    <circle className="stack-seal" cx="145" cy="124" r="22" fill="url(#seal)" stroke="white" strokeWidth="2"/>
    <path d="M145 114v19m-7-7 7 7 7-7" stroke="white" strokeLinecap="round" strokeLinejoin="round" strokeWidth="3"/>
  </svg>
}
