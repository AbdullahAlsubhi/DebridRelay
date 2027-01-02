cask "debridrelay" do
  version "0.14.10"
  sha256 "508dcd3fe9708169d9a278c2af0b7032a30b3bb26b95ee1b500b41af5af03260"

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