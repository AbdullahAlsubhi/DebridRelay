cask "debridrelay" do
  version "0.14.9"
  sha256 "8d661bc3776f80e162b7a116aefd1ff354780a52d6afc190ad1f3dce640b0ceb"

  url "https://github.com/AbdullahAlsubhi/DebridRelay/releases/download/v#{version}/DebridRelay_#{version}_universal.dmg",
      verified: "github.com/AbdullahAlsubhi/DebridRelay/"
  name "DebridRelay"
  desc "Debrid cloud manager, plugin search, and 32-connection download manager"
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
