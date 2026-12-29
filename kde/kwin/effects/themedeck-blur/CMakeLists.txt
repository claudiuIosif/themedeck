cmake_minimum_required(VERSION 3.16)
project(kwin-effects-themedeck-blur)

set(KF_MIN_VERSION "6.0.0")
set(QT_MIN_VERSION "6.6.0")

find_package(ECM REQUIRED NO_MODULE)
set(CMAKE_MODULE_PATH ${CMAKE_MODULE_PATH} ${ECM_MODULE_PATH})

include(FeatureSummary)
include(KDEInstallDirs)
include(KDECMakeSettings)
include(KDECompilerSettings NO_POLICY_SCOPE)
include(ECMQtDeclareLoggingCategory)

find_package(Qt6 ${QT_MIN_VERSION} CONFIG REQUIRED COMPONENTS Core Gui Widgets DBus Quick Qml)
find_package(KF6 ${KF_MIN_VERSION} REQUIRED COMPONENTS Config ConfigWidgets CoreAddons WindowSystem I18n KCMUtils)
find_package(KWin REQUIRED COMPONENTS kwineffects)
find_package(KDecoration3 REQUIRED)
find_package(XCB COMPONENTS XCB)

# Install into KWin's actual Qt6 plugin path on this system.
set(KDE_INSTALL_PLUGINDIR "/usr/lib64/qt6/plugins" CACHE PATH "Qt plugin install dir" FORCE)

set(CMAKE_LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")

set(blur_SOURCES
    blur.cpp
    main.cpp
    blur.qrc
)

kconfig_add_kcfg_files(blur_SOURCES blurconfig.kcfgc)

kcoreaddons_add_plugin(themedeck_blur SOURCES ${blur_SOURCES} INSTALL_NAMESPACE "kwin/effects/plugins")
target_link_libraries(themedeck_blur PRIVATE
    KWin::kwin
    KF6::ConfigCore
    KF6::ConfigGui
    KF6::CoreAddons
    KF6::WindowSystem
    KF6::I18n
    Qt6::Core
    Qt6::Gui
    Qt6::DBus
    Qt6::Quick
    Qt6::Qml
    KDecoration3::KDecoration
    XCB::XCB
)

feature_summary(WHAT ALL FATAL_ON_MISSING_REQUIRED_PACKAGES)
