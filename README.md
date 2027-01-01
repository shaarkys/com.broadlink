# Homey

Use [Homey](https://www.athom.com/) together with [Broadlink devices](http://www.ibroadlink.com/).

# Supported devices

* [A1](http://www.ibroadlink.com/a1/) - Environment Sensor
* [RM3 mini](http://www.ibroadlink.com/rmMini3/)
  The RM3 Mini is a wifi to IR (infrared) device. It can learn IR commands and transmit them.
* [RM Pro](http://www.ibroadlink.com/rmPro)  - IR
* [RM Pro Plus](http://www.ibroadlink.com/rmPro+)   - IR + RF
* RM4 Pro - IR + RF
* [RM3 Mini / RM4 Mini / RM4 Pro / RM5 Plus (Cloud)](docs/rm-cloud.md) - separate EU-account drivers for saved appliance remotes, configurable controls and command refresh; physical cloud control still requires model testing
* [RM Max](docs/RM-Max-cloud.md) - BroadLink EU saved IR/RF commands and optional tested local credentials; Magic Home advertised remote controls and temperature/humidity sensors, automatic cloud refresh and connection recovery
* SP1  - power socket switch
* SP2  - power socket switch with nightlight and meter
* SP3S - power socket switch with meter
* MP1 - 4 way power socket switch
* Hysen - thermostat. this is an oem device, also available with other brandnames,
           such as [Beok](http://www.beok-controls.com/product.asp)
* Dooya - [motorized curtain](http://en.dooya.com/products_3.html)

Others might follow...

BroadLink EU cloud drivers also support [email verification-code sign-in and Repair](docs/email-code-sign-in.md).

## Local RM4 Pro

If you use a regular USB cable, turn off **Read the HTS2 sensor** in the device settings. This stops temperature and humidity requests. Device Lock checks continue independently. With polling enabled, the app checks once a minute and gradually waits up to 15 minutes after missing or all-zero readings. It keeps the last valid measurements.

Local IR and RF commands run one at a time. If the RM4 Pro does not acknowledge a command within five seconds, Homey reports a failure. The app does not resend it because the remote may already have transmitted it. Wait for the pause shown in the error message before trying another command.

## Local RM3 Mini, RM4 Mini and RM4 Pro without internet

Some BroadLink firmware leaves Wi-Fi about every three minutes when it cannot reach the BroadLink cloud. If you block internet access and see this, turn on **Keep connected without internet** in the device settings. It is off by default. Homey then sends a small local message every 15 seconds (RM4) or every 60 seconds (RM3 Mini). The device does not confirm these messages, so check its Wi-Fi uptime in your router.

On RM4 devices, the message also sets the device clock to UTC. This may affect timers saved in the BroadLink app. Not all models and firmware versions have been tested.

# Debug and Error log

In the application settings, there are 2 flags to enable logging: Debug and Sentry.
* Debug logging dumps messages via the console log. This only works if the app is
  started in debug mode from a PC (using 'athom app run --remote')
* Sentry is currently disabled

# Reference

This app is based on the hard work of other people.

See:
* <https://github.com/mjg59/python-broadlink>
* <https://github.com/davorf/BlackBeanControl>
* <https://github.com/frankjoke/ioBroker.broadlink2>
* <https://github.com/lprhodes/homebridge-broadlink-rm/tree/master/helpers>
* <http://peter.windridge.org.uk/playing-with-cheap-iot-devices>  (hysen thermostat)

Protocol:
* <https://blog.ipsumdomus.com/broadlink-smart-home-devices-complete-protocol-hack-bc0b4b397af1>

# NodeJS modules

requires the following NodeJS modules
* dgram
* crc

# app.json

app.json is split in serveral files (driver.compose.json et all).
In order to create a full app.json, open a commandline (i.e. terminal):

 > cd com.broadlink
 > athom app validate

# Version

See <https://homey.app/en-us/app/com.broadlink/Broadlink/> for Changelog

## Support development

If this integration is useful to you, you can optionally support my ongoing development and maintenance:

- [GitHub Sponsors](https://github.com/sponsors/shaarkys)
- [Ko-fi](https://ko-fi.com/bretislavkubesa)
- [PayPal](https://www.paypal.com/paypalme/bkubesa)

Contributions are appreciated, never required, and do not affect features or support.
