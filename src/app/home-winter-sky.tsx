/** The hills span the screen. The two woods keep their proportions, even on
 *  narrow screens. SiteSnow supplies the moving flakes above this scene. */
export default function HomeWinterSky() {
  return (
    <div className="nx-sky" data-nx-p="" aria-hidden="true">
      <i className="nx-stars" />
      <svg className="nx-hills" viewBox="0 0 1440 140" preserveAspectRatio="none">
        <defs>
          <linearGradient id="nx-frost" x2="0" y2="1">
            <stop stopColor="#e4efff" />
            <stop offset=".45" stopColor="#88baf9" />
            <stop offset="1" stopColor="#3d68ac" />
          </linearGradient>
          <linearGradient id="nx-drift" x2=".2" y2="1">
            <stop stopColor="#cfdeff" />
            <stop offset=".45" stopColor="#628fdb" />
            <stop offset="1" stopColor="#214681" />
          </linearGradient>
          <radialGradient id="nx-firelight">
            <stop stopColor="#ffdc80" />
            <stop offset="1" stopColor="#ff8b23" stopOpacity="0" />
          </radialGradient>

          {/* Each tier has dark needles below the overhanging snow. */}
          <g id="nx-bough">
            <path fill="#081d3d" d="M0 0 Q-32 48 -88 82 L-73 79 -108 112 -58 98 -66 111 -24 98 -29 111 3 96 39 109 36 98 72 107 63 95 101 108 81 82 95 86 Q38 50 0 0" />
            <path fill="#20477f" d="M0 6 Q-44 64 -98 90 L-67 84 -93 106 -40 85 -49 98 -6 78 32 94 25 82 81 101 66 84 99 90 Q47 62 0 6" />
            <path fill="url(#nx-frost)" d="M0 0 Q-18 24 -46 43 L-41 44 Q-68 70 -95 78 Q-110 93 -82 85 L-63 76 Q-67 89 -51 79 L-18 59 -22 70 Q-12 70 1 58 Q30 82 24 66 L54 82 Q73 91 62 76 L90 90 Q108 92 94 79 Q73 69 51 47 L58 49 Q22 26 0 0" />
            <path fill="#c7e1ff" d="M-96 79 Q-69 68 -51 51 L-58 65 -46 64 Q-78 75 -84 82Z M-32 58 Q-11 40 -5 28 Q-6 50 -32 58 M9 32 Q39 59 51 56 L48 49 Q74 72 94 79 Q84 81 68 73 L73 79 Q37 59 31 66Z" />
            <path fill="#eaf4ff" d="M-4 18 0 0 Q15 20 58 49 L44 42 65 61 33 44 35 53 4 25 -9 38Z" />
          </g>
          <g id="nx-fir">
            <path fill="#0c2244" d="M-7 0 0 -385 7 0Z" />
            <use href="#nx-bough" transform="translate(0 -126) rotate(3) scale(1 1.14)" />
            <use href="#nx-bough" transform="translate(-2 -194) rotate(-6) scale(-.87 1.06)" />
            <use href="#nx-bough" transform="translate(3 -245) rotate(4) scale(.78 .94)" />
            <use href="#nx-bough" transform="translate(-1 -288) rotate(-3) scale(-.6 .82)" />
            <use href="#nx-bough" transform="translate(3 -331) rotate(5) scale(.49 .79)" />
            <use href="#nx-bough" transform="translate(1 -356) scale(-.35 .62)" />
            <use href="#nx-bough" transform="translate(0 -379) rotate(-4) scale(.25 .5)" />
            <use href="#nx-bough" transform="translate(0 -403) scale(.15 .43)" />
          </g>

          <g id="nx-window">
            <rect x="-3" y="-3" width="26" height="32" fill="#522619" />
            <rect width="20" height="26" fill="#ffda76" />
            <path stroke="#81331d" strokeWidth="2" d="M10 0V26M0 11H20" />
            <ellipse cx="10" cy="13" rx="33" ry="34" fill="url(#nx-firelight)" opacity=".54" />
          </g>
          <g id="nx-cabin">
            <path fill="#151f37" d="M73 377H155V450H73Z" />
            <path fill="#482a2a" d="M136 384 175 343 214 384V450H136Z" />
            <path stroke="#0c1429" strokeWidth="2" opacity=".55" d="M74 400H214M74 410H214M74 420H214M74 430H214" />
            <use href="#nx-window" x="166" y="397" />
            <use href="#nx-window" transform="translate(170 369) scale(.55)" />
            <use href="#nx-window" transform="translate(100 401) scale(.68)" />
            <path fill="#14213d" d="M59 392 103 343H177L228 390 219 395 175 356 136 395Z" />
            <path fill="url(#nx-frost)" d="M57 382 96 339 Q100 334 115 335 L174 333 Q180 333 184 338 L230 383 Q233 394 221 388 L175 346 135 388 Q132 394 125 388 L94 386 Q87 391 82 386 L60 388 Q54 388 57 382" />
            <path fill="#eff6ff" d="M58 381 96 339 Q100 334 115 335 L174 333 Q180 333 184 338 L228 381 176 340 119 344 Q102 342 97 347Z" />
            <path fill="#432f36" d="M98 358V320H114V354L107 361Z" />
            <path fill="#915141" d="M107 361V320H114V354Z" />
            <rect fill="#e6f1ff" x="95" y="316" width="22" height="7" rx="3" />
          </g>

          <g id="nx-woods">
            <use href="#nx-fir" transform="translate(349 470) scale(.19)" opacity=".5" />
            <use href="#nx-fir" transform="translate(230 456) scale(.48)" opacity=".65" />
            <use href="#nx-fir" transform="translate(264 456) scale(.38)" />
            <use href="#nx-cabin" />
            <path fill="url(#nx-drift)" d="M0 398 Q46 404 116 421 T253 448 Q370 456 514 500H0Z" />
            <path fill="#e0efff" opacity=".55" d="M0 398 Q46 404 116 421 T253 448 Q166 447 79 428Z" />
            <ellipse fill="url(#nx-firelight)" cx="180" cy="438" rx="68" ry="9" transform="rotate(10 180 438)" />
            <path fill="#224881" opacity=".45" d="M0 445 Q70 433 195 470 T398 500H0Z" />
          </g>
        </defs>
        <path fill="#2b5290" d="M0 21 Q210 92 386 69 T763 98 Q983 49 1110 72 T1440 18V140H0Z" />
        <path fill="url(#nx-drift)" d="M0 62 Q197 56 401 83 T764 103 Q987 74 1120 80 T1440 42V140H0Z" />
        <path fill="#294f91" d="M0 110 Q382 76 668 114 T1120 109 Q1328 80 1440 99V140H0Z" />
      </svg>
      <svg className="nx-grove" viewBox="0 0 420 500">
        <use href="#nx-fir" transform="translate(304 460) scale(.25)" opacity=".6" />
        <use href="#nx-fir" transform="translate(152 434) scale(.67)" opacity=".86" />
        <use href="#nx-fir" transform="translate(37 436) scale(1.04)" />
        <use href="#nx-woods" />
      </svg>
      <svg className="nx-grove nx-grove-right" viewBox="0 0 420 500">
        <use href="#nx-fir" transform="translate(320 462) scale(.32)" opacity=".6" />
        <use href="#nx-fir" transform="translate(188 445) scale(.56)" opacity=".8" />
        <use href="#nx-fir" transform="translate(100 433) scale(.74)" />
        <use href="#nx-fir" transform="translate(22 439) scale(.94)" />
        <use href="#nx-woods" />
      </svg>
    </div>
  );
}

/** The closing scene looks out from the village. Reuse the hero's firs,
 *  keeping the moon and the mountain pass in view on narrow screens. */
export function WinterRange() {
  return (
    <svg className="nx-range" viewBox="0 0 1440 270" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      <defs>
        <linearGradient id="nx-ridge" x2="0" y2="1">
          <stop stopColor="#6498db" />
          <stop offset="1" stopColor="#132e58" />
        </linearGradient>
        <radialGradient id="nx-moonlight">
          <stop stopColor="#ffe9b2" stopOpacity=".45" />
          <stop offset="1" stopColor="#ffce7b" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="720" cy="160" r="160" fill="url(#nx-moonlight)" />
      <circle cx="720" cy="160" r="53" fill="#ffe6ab" />
      <path fill="url(#nx-ridge)" d="M0 95 160 42 318 134 423 58 507 115 537 101 644 168 727 193 853 117 894 130 1030 44 1140 128 1259 59 1440 110V270H0Z" />
      <path fill="#bedaff" d="M318 134 423 58 507 115 442 86 459 111 418 81 376 114 385 100ZM894 130 1030 44 1140 128 1058 84 1072 105 1028 70 1005 98 1010 76Z" />
      <path fill="#2f5591" d="M0 53 212 156 283 103 454 188 528 153 725 210 930 160 987 175 1156 94 1268 145 1440 77V270H0Z" />
      <path fill="#172f59" d="M0 128Q222 146 500 203T894 217Q1101 172 1440 118V270H0Z" />
      <path fill="url(#nx-drift)" d="M0 166Q151 133 448 205T910 217Q1180 156 1440 157V270H0Z" />
      {[0, 1440].map((x) => (
        <g key={x} transform={x ? "translate(1440 0) scale(-1 1)" : undefined}>
          <use href="#nx-fir" transform="translate(38 219) scale(.54)" />
          <use href="#nx-fir" transform="translate(114 221) scale(.34)" />
          <use href="#nx-fir" transform="translate(165 225) scale(.42)" />
          <use href="#nx-fir" transform="translate(236 232) scale(.22)" />
          <use href="#nx-fir" transform="translate(276 231) scale(.16)" />
          <use href="#nx-fir" transform="translate(400 250) scale(.21)" />
          <use href="#nx-fir" transform="translate(434 250) scale(.14)" />
        </g>
      ))}
      <path fill="#204379" d="M0 196Q145 211 410 236T889 253Q1290 186 1440 199V270H0Z" />
      <path fill="#0b1b36" d="M0 218Q177 199 440 253Q579 278 1060 245L1440 202V270H0Z" />
    </svg>
  );
}
