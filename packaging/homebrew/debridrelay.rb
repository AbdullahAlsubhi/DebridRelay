cask "debridrelay" do
  version "0.14.11"
  sha256 "89486e3688fe43c1fb918132e905c32aec24314689949fcabb481bd798b6175e"

  url "https://github.com/AbdullahAlsubhi/DebridRelay/releases/download/v#{version}/DebridRelay_#{version}_universal.dmg",
      verified: "github.com/AbdullahAlsubhi/DebridRelay/"
  name "DebridRelay"
  desc "Debrid cloud manager, plugin search, and multi-connection download manager"
  homepage "https://abdullahalsubhi.github.io/DebridRelay/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :big_sur"

  app "DebridRelay.app"

  zap trash: [
    "~/Library/Application Support/app.debridrelay.desktop",
    "~/Library/Caches/app.debridrelay.desktop",
    "~/Library/Preferences/app.debridrelay.desktop.plist",
    "~/Library/Saved Application State/app.debridrelay.desktop.savedState",
    "~/Library/WebKit/app.debridrelay.desktop",
  ]
end