// GeneralsX @feature Android port 11/07/2026 This file is NOT ported from
// upstream -- it's our own glue reading the Android launcher's session
// marker file and kicking off GeneralsOnline login. TheNGMPGame and
// OnKickedFromLobby() used to be stubbed here (upstream defines them in
// WOLGameSetupMenu.cpp, which this port originally skipped); now that the
// real WOLGameSetupMenu.cpp/WOLWelcomeMenu.cpp/etc. are ported too, those
// stubs were deleted to avoid duplicate-symbol link errors.

#include "GameNetwork/GeneralsOnline/NGMP_interfaces.h"
#include "GameClient/GameText.h"
#include "GameNetwork/GeneralsOnline/GeneralsOnline_AndroidGlue.h"
#include "GameNetwork/GeneralsOnline/OnlineServices_Auth.h"
#include "GameNetwork/GameSpyOverlay.h"
#include "GameClient/Shell.h"
#include "Common/GameEngine.h"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#if defined(__ANDROID__)
#include <SDL3/SDL.h>
#endif

namespace
{
	struct StoredOnlineSession
	{
		std::string sessionToken;
		std::string userId;
		std::string displayName;
		std::string wsUri;
		std::string machineGuid;
		std::string macAddr;
		std::string volSerial;
		std::string refreshToken;
		std::string apiBase;
	};

	std::string MarkerPath()
	{
		if (const char* envPath = std::getenv("DFG_ONLINE_SESSION_FILE"))
		{
			if (envPath[0] != '\0')
			{
				return std::string(envPath);
			}
		}
#if defined(__ANDROID__)
		const char* internalPath = SDL_GetAndroidInternalStoragePath();
		return internalPath != nullptr ? std::string(internalPath) + "/generalsonline_session.txt" : std::string();
#elif defined(__APPLE__)
		const char* home = std::getenv("HOME");
		return (home != nullptr && home[0] != '\0')
			? std::string(home) + "/Library/Application Support/DFGZeroHour/generalsonline_session.txt"
			: std::string();
#elif defined(_WIN32)
		const char* appData = std::getenv("APPDATA");
		return (appData != nullptr && appData[0] != '\0')
			? std::string(appData) + "\\DFGZeroHour\\generalsonline_session.txt"
			: std::string();
#else
		const char* xdg = std::getenv("XDG_CONFIG_HOME");
		if (xdg != nullptr && xdg[0] != '\0')
		{
			return std::string(xdg) + "/dfg-zerohour/generalsonline_session.txt";
		}
		const char* home = std::getenv("HOME");
		return (home != nullptr && home[0] != '\0')
			? std::string(home) + "/.config/dfg-zerohour/generalsonline_session.txt"
			: std::string();
#endif
	}

	// Reads the plain "key=value" session marker written by the Android launcher
	// or the desktop DFG Online Sign In helper.
	bool ReadStoredSession(StoredOnlineSession& outSession)
	{
		const std::string markerPath = MarkerPath();
		if (markerPath.empty())
		{
			fprintf(stderr, "DEBUG-ONLINE: ReadStoredSession bail -- MarkerPath() returned empty\n");
			fflush(stderr);
			return false;
		}

		FILE* f = fopen(markerPath.c_str(), "r");
		if (f == nullptr)
		{
			fprintf(stderr, "DEBUG-ONLINE: ReadStoredSession bail -- could not open '%s' (not signed in yet?)\n", markerPath.c_str());
			fflush(stderr);
			return false;
		}

		char line[2048];
		while (fgets(line, sizeof(line), f) != nullptr)
		{
			size_t len = strlen(line);
			while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r'))
			{
				line[--len] = '\0';
			}

			char* eq = strchr(line, '=');
			if (eq == nullptr)
			{
				continue;
			}
			*eq = '\0';
			const char* key = line;
			const char* value = eq + 1;

			if (strcmp(key, "session_token") == 0) outSession.sessionToken = value;
			else if (strcmp(key, "user_id") == 0) outSession.userId = value;
			else if (strcmp(key, "display_name") == 0) outSession.displayName = value;
			else if (strcmp(key, "ws_uri") == 0) outSession.wsUri = value;
			else if (strcmp(key, "machine_guid") == 0) outSession.machineGuid = value;
			else if (strcmp(key, "mac_addr") == 0) outSession.macAddr = value;
			else if (strcmp(key, "vol_serial") == 0) outSession.volSerial = value;
			else if (strcmp(key, "refresh_token") == 0) outSession.refreshToken = value;
			else if (strcmp(key, "api_base") == 0) outSession.apiBase = value;
		}
		fclose(f);

		bool bValid = !outSession.sessionToken.empty() && !outSession.wsUri.empty();
		fprintf(stderr, "DEBUG-ONLINE: ReadStoredSession parsed '%s' -- hasToken=%d hasWsUri=%d valid=%d\n",
			markerPath.c_str(), !outSession.sessionToken.empty(), !outSession.wsUri.empty(), (int)bValid);
		fflush(stderr);
		return bValid;
	}
}

void GeneralsOnline_GetDeviceIdentity(std::string& outMachineGuid,
	std::string& outMacAddr, std::string& outVolSerial)
{
	outMachineGuid.clear();
	outMacAddr.clear();
	outVolSerial.clear();

	static bool s_read = false;
	static std::string s_machineGuid;
	static std::string s_macAddr;
	static std::string s_volSerial;

	if (!s_read)
	{
		StoredOnlineSession session;
		ReadStoredSession(session);
		s_machineGuid = session.machineGuid;
		s_macAddr = session.macAddr;
		s_volSerial = session.volSerial;
		s_read = true;
	}

	outMachineGuid = s_machineGuid;
	outMacAddr = s_macAddr;
	outVolSerial = s_volSerial;
}

#if defined(__ANDROID__)
namespace
{
	// Launchers up to 1.3.0 keep the refresh token only in their SharedPreferences, an XML file in
	// this same app's data directory (files/../shared_prefs). A JWT is [A-Za-z0-9._-] only, so it
	// needs no XML unescaping.
	bool ReadRefreshTokenFromLauncherPrefs(std::string& out)
	{
		const char* internalPath = SDL_GetAndroidInternalStoragePath();
		if (internalPath == nullptr)
		{
			return false;
		}
		std::string path = std::string(internalPath) + "/../shared_prefs/generalsonline_session.xml";
		FILE* f = fopen(path.c_str(), "r");
		if (f == nullptr)
		{
			return false;
		}
		std::string xml;
		char buf[4096];
		size_t n;
		while ((n = fread(buf, 1, sizeof(buf), f)) > 0)
		{
			xml.append(buf, n);
		}
		fclose(f);
		const std::string key = "<string name=\"refresh_token\">";
		size_t start = xml.find(key);
		if (start == std::string::npos)
		{
			return false;
		}
		start += key.size();
		size_t end = xml.find("</string>", start);
		if (end == std::string::npos || end == start)
		{
			return false;
		}
		out = xml.substr(start, end - start);
		return true;
	}
}
#endif

bool GeneralsOnline_ReadStoredRefreshToken(std::string& outRefreshToken)
{
	outRefreshToken.clear();
	StoredOnlineSession session;
	ReadStoredSession(session);
	if (!session.refreshToken.empty())
	{
		outRefreshToken = session.refreshToken;
		return true;
	}
#if defined(__ANDROID__)
	return ReadRefreshTokenFromLauncherPrefs(outRefreshToken);
#else
	return false;
#endif
}

bool GeneralsOnline_StoreRenewedSession(const std::string& sessionToken, const std::string& refreshToken)
{
	std::string path = MarkerPath();
	if (path.empty())
	{
		return false;
	}
	std::string content;
	FILE* in = fopen(path.c_str(), "r");
	if (in != nullptr)
	{
		char line[4096];
		while (fgets(line, sizeof(line), in) != nullptr)
		{
			if (strncmp(line, "session_token=", 14) == 0 || strncmp(line, "refresh_token=", 14) == 0)
			{
				continue;
			}
			content += line;
			if (!content.empty() && content.back() != '\n')
			{
				content += '\n';
			}
		}
		fclose(in);
	}
	content = "session_token=" + sessionToken + "\n" + content;
	if (!refreshToken.empty())
	{
		content += "refresh_token=" + refreshToken + "\n";
	}

	std::string tmp = path + ".tmp";
	FILE* out = fopen(tmp.c_str(), "w");
	if (out == nullptr)
	{
		return false;
	}
	bool bOk = fwrite(content.data(), 1, content.size(), out) == content.size();
	bOk = (fclose(out) == 0) && bOk;
	if (!bOk || rename(tmp.c_str(), path.c_str()) != 0)
	{
		remove(tmp.c_str());
		return false;
	}
	return true;
}

bool TryStartGeneralsOnline()
{
	fprintf(stderr, "DEBUG-ONLINE: TryStartGeneralsOnline enter\n");
	fflush(stderr);
	StoredOnlineSession session;
	if (!ReadStoredSession(session))
	{
		fprintf(stderr, "DEBUG-ONLINE: TryStartGeneralsOnline -- no valid session, falling through to legacy path\n");
		fflush(stderr);
		return false;
	}
	fprintf(stderr, "DEBUG-ONLINE: TryStartGeneralsOnline -- session found, userId=%s displayName=%s\n",
		session.userId.c_str(), session.displayName.c_str());
	fflush(stderr);

	if (NGMP_OnlineServicesManager::GetInstance() == nullptr)
	{
		NGMP_OnlineServicesManager::CreateInstance();
		NGMP_OnlineServicesManager::GetInstance()->Init();
	}

	NGMP_OnlineServices_AuthInterface* pAuthInterface = NGMP_OnlineServicesManager::GetInterface<NGMP_OnlineServices_AuthInterface>();
	if (pAuthInterface != nullptr)
	{
		int64_t userID = static_cast<int64_t>(std::strtoll(session.userId.c_str(), nullptr, 10));
		pAuthInterface->SetExternalSession(session.sessionToken, userID, session.displayName);
		pAuthInterface->GoToDetermineNetworkCaps();
	}

	ClearGSMessageBoxes();
	GSMessageBoxNoButtons(UnicodeString(L"GeneralsOnline"), TheGameText->fetch("GX:Connecting"), false);

	const std::string wsUri = session.wsUri;
	auto connect = [wsUri]()
	{
		fprintf(stderr, "DEBUG-ONLINE: TryStartGeneralsOnline -- calling OnLogin, wsUri=%s\n", wsUri.c_str());
		fflush(stderr);
		NGMP_OnlineServicesManager::GetInstance()->OnLogin(ELoginResult::Success, wsUri.c_str(), []()
			{
				fprintf(stderr, "DEBUG-ONLINE: OnLogin callback fired, pushing WOLWelcomeMenu.wnd\n");
				fflush(stderr);
				ClearGSMessageBoxes();
				TheShell->push("Menus/WOLWelcomeMenu.wnd");
			});
		fprintf(stderr, "DEBUG-ONLINE: TryStartGeneralsOnline -- OnLogin call returned, exiting\n");
		fflush(stderr);
	};

	if (pAuthInterface != nullptr && pAuthInterface->SessionTokenExpiresWithin(60))
	{
		fprintf(stderr, "DEBUG-ONLINE: TryStartGeneralsOnline -- session token (nearly) expired, renewing first\n");
		fflush(stderr);
		pAuthInterface->RefreshToken([connect, pAuthInterface](bool bRenewed)
			{
				if (!bRenewed && pAuthInterface->SessionTokenExpiresWithin(0))
				{
					fprintf(stderr, "DEBUG-ONLINE: TryStartGeneralsOnline -- session could not be renewed, not connecting\n");
					fflush(stderr);
					AbortGeneralsOnlineStart(true, nullptr);
					return;
				}
				connect();
			});
	}
	else
	{
		connect();
	}

	return true;
}

std::string GeneralsOnline_GetCustomApiBase()
{
	StoredOnlineSession session;
	ReadStoredSession(session);
	std::string base = session.apiBase;
	while (!base.empty() && base.back() == '/')
	{
		base.pop_back();
	}
	return base;
}
