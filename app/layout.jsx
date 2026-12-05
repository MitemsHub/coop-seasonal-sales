// app/layout.jsx
import './globals.css'
import Navbar from './components/Navbar'
import BackToTop from './components/BackToTop'
import ExhibitionStatusToasts from './components/ExhibitionStatusToasts'
import FoodStatusToasts from './components/FoodStatusToasts'
import RamStatusToasts from './components/RamStatusToasts'
import { AuthProvider } from './contexts/AuthContext'
import { ThemeProvider } from './contexts/ThemeContext'
import ToastProvider from './components/ui/Toast'
import { Geist, Geist_Mono } from 'next/font/google'
import PageTransition from './components/PageTransition'
import ChatWidget from './components/ChatWidget'
import PwaRegister from './components/PwaRegister'
import { SpeedInsights } from '@vercel/speed-insights/next'
import { siteMetadata } from '../lib/siteMetadata'
import { structuredData } from '../lib/schema'

const geist = Geist({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-geist-sans',
})

const geistMono = Geist_Mono({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-geist-mono',
})

// Head metadata lives in lib/siteMetadata.js (single source of truth, covered
// by unit tests): metadataBase, canonical resolution, og:type, brand title.
export const metadata = siteMetadata

// Browser/OS chrome colour for PWA + mobile tabs (matches --color-brand-700).
export const viewport = {
  themeColor: '#1d6746',
}

// Product photos are served straight from Supabase Storage on another origin.
// Opening that connection while the HTML is still parsing saves the TLS
// handshake on the first row of images.
const imageOrigin = process.env.NEXT_PUBLIC_SUPABASE_URL || ''

export default function RootLayout({ children }) {
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <head>
        {imageOrigin && (
          <>
            <link rel="preconnect" href={imageOrigin} crossOrigin="anonymous" />
            <link rel="dns-prefetch" href={imageOrigin} />
          </>
        )}
        {/* Apply saved/system theme before first paint to avoid a flash.
            The theme is stored per role: theme:admin | theme:rep | theme:member | theme:guest,
            with a fallback to the legacy single 'theme' key. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var u=null;try{u=JSON.parse(localStorage.getItem('user'))}catch(e){}
var r=(u&&(u.type==='admin'||u.type==='rep'||u.type==='member'))?u.type:'guest';
var t=localStorage.getItem('theme:'+r)||localStorage.getItem('theme');
if(t==='dark'||(!t&&window.matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}`,
          }}
        />
        {/* JSON-LD identity (Organization + WebSite + SoftwareApplication) —
            parsed by search/AI crawlers to verify who runs this site. */}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
        />
      </head>
      <body className="min-h-screen bg-canvas text-fg antialiased">
        {/* ThemeProvider reads the signed-in role via useAuth, so it must live inside AuthProvider. */}
        <AuthProvider>
          <ThemeProvider>
            <ToastProvider>
              <Navbar />
              <BackToTop />
              <ExhibitionStatusToasts />
              <FoodStatusToasts />
              <RamStatusToasts />
              <main className="w-full">
                <PageTransition>{children}</PageTransition>
              </main>
              <ChatWidget />
              <PwaRegister />
              {/* Real-user Core Web Vitals — reports to Vercel for members and
                  staff alike, so slow pages are measured rather than guessed. */}
              <SpeedInsights />
            </ToastProvider>
          </ThemeProvider>
        </AuthProvider>
      </body>
    </html>
  )
}
